//! Schedule recurrence calculation. Same answers as `src/shared/schedules.ts`,
//! which clients use to preview the next run.

use jiff::civil::{Date, DateTime};
use jiff::tz::{AmbiguousOffset, Offset, TimeZone, TimeZoneDatabase};
use jiff::{Timestamp, ToSpan};
use serde_json::Value;

#[cfg(test)]
mod tests;

/// The zone vocabulary every client validates against.
const ZONE_TABLE: &str = include_str!("../../../../src/shared/scheduleTimeZones.ts");

const CRON_SEARCH_YEARS: i64 = 10;
const NO_OCCURRENCE: &str = "No real cron occurrence exists within the supported search window.";

/// The name to store for a client-supplied zone, or `None` when clients would
/// refuse it.
pub(crate) fn canonical_time_zone(name: &str) -> Option<String> {
    if is_offset(name) {
        return Some(name.to_owned());
    }
    let wanted = name.to_ascii_lowercase();
    ZONE_TABLE.lines().find_map(|line| {
        let (key, value) = line.trim().split_once(':')?;
        if key.trim_matches('"') != wanted {
            return None;
        }
        Some(
            value
                .trim()
                .trim_end_matches(',')
                .trim_matches('"')
                .to_owned(),
        )
    })
}

/// `[+-]HH`, `[+-]HHMM` or `[+-]HH:MM`.
fn is_offset(name: &str) -> bool {
    offset_seconds(name).is_some()
}

fn offset_seconds(name: &str) -> Option<i32> {
    let sign = match name.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits = |part: &str, max: i32| {
        (part.len() == 2 && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse::<i32>().ok())
            .flatten()
            .filter(|n| *n <= max)
    };
    let hours = digits(name.get(1..3)?, 23)?;
    let rest = name.get(3..)?;
    let minutes = if rest.is_empty() {
        0
    } else {
        digits(rest.strip_prefix(':').unwrap_or(rest), 59)?
    };
    Some(sign * (hours * 3_600 + minutes * 60))
}

fn time_zone(name: &str) -> Result<TimeZone, String> {
    let invalid = || "Invalid IANA time zone.".to_owned();
    let canonical = canonical_time_zone(name.trim()).ok_or_else(invalid)?;
    match offset_seconds(&canonical) {
        Some(seconds) => Offset::from_seconds(seconds)
            .map(TimeZone::fixed)
            .map_err(|_| invalid()),
        // Some Linux systems leave out the older names that browsers still use.
        None => TimeZone::get(&canonical)
            .or_else(|_| TimeZoneDatabase::bundled().get(&canonical))
            .map_err(|_| invalid()),
    }
}

/// A parsed five-field numeric cron expression, one bit per allowed value.
#[derive(Debug)]
pub(crate) struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    /// Bit 0 is Sunday; the input's 7 is folded into it.
    weekdays: u64,
    any_day: bool,
    any_weekday: bool,
}

fn has(mask: u64, value: i8) -> bool {
    u32::try_from(value)
        .ok()
        .and_then(|bit| mask.checked_shr(bit))
        .is_some_and(|shifted| shifted & 1 == 1)
}

fn cron_field(field: &str, min: u32, max: u32) -> Option<u64> {
    let number = |text: &str| {
        (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
            .then(|| text.parse::<u32>().ok())
            .flatten()
    };
    let mut mask = 0;
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => (range, Some(number(step)?)),
            None => (part, None),
        };
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((start, end)) = range.split_once('-') {
            (number(start)?, number(end)?)
        } else {
            let start = number(range)?;
            (start, if step.is_some() { max } else { start })
        };
        let step = step.unwrap_or(1);
        if step < 1 || step > max - min + 1 || start < min || end < start || end > max {
            return None;
        }
        for value in (start..=end).step_by(step as usize) {
            mask |= 1 << value;
        }
    }
    Some(mask)
}

impl Cron {
    /// `expression` must already be whitespace-normalized.
    fn parse(expression: &str) -> Result<Self, String> {
        let invalid = || "Invalid five-field cron expression.".to_owned();
        let fields: Vec<&str> = expression.split(' ').collect();
        let [minutes, hours, days, months, weekdays] = fields[..] else {
            return Err(invalid());
        };
        let week = cron_field(weekdays, 0, 7).ok_or_else(invalid)?;
        Ok(Self {
            minutes: cron_field(minutes, 0, 59).ok_or_else(invalid)?,
            hours: cron_field(hours, 0, 23).ok_or_else(invalid)?,
            days: cron_field(days, 1, 31).ok_or_else(invalid)?,
            months: cron_field(months, 1, 12).ok_or_else(invalid)?,
            weekdays: (week | (week >> 7)) & 0x7f,
            any_day: days == "*",
            any_weekday: weekdays == "*",
        })
    }

    /// Standard cron: when both day fields are restricted, either may match.
    fn matches_date(&self, date: Date) -> bool {
        if !has(self.months, date.month()) {
            return false;
        }
        let day = has(self.days, date.day());
        let weekday = has(self.weekdays, date.weekday().to_sunday_zero_offset());
        match (self.any_day, self.any_weekday) {
            (false, false) => day || weekday,
            (false, true) => day,
            (true, false) => weekday,
            (true, true) => true,
        }
    }

    /// The first wall time after `after` that exists in `zone`. Skipped
    /// spring-forward times never fire; repeated fall-back times fire once.
    fn next(&self, zone: &TimeZone, after: Timestamp) -> Result<i64, String> {
        let local = zone.to_datetime(after);
        let limit = local
            .checked_add(CRON_SEARCH_YEARS.years())
            .map_err(|_| NO_OCCURRENCE.to_owned())?;
        // A fold can put an earlier wall date after `after`.
        let mut date = local.date().yesterday().map_err(|e| e.to_string())?;
        while date <= limit.date() {
            if self.matches_date(date) {
                for hour in (0..24).filter(|h| has(self.hours, *h)) {
                    for minute in (0..60).filter(|m| has(self.minutes, *m)) {
                        let wall = date.at(hour, minute, 0, 0);
                        let Some(at) = first_instance(zone, wall) else {
                            continue;
                        };
                        if at > after && wall <= limit {
                            return Ok(at.as_millisecond());
                        }
                    }
                }
            }
            date = date.tomorrow().map_err(|e| e.to_string())?;
        }
        Err(NO_OCCURRENCE.to_owned())
    }
}

fn first_instance(zone: &TimeZone, wall: DateTime) -> Option<Timestamp> {
    let ambiguous = zone.to_ambiguous_timestamp(wall);
    if matches!(ambiguous.offset(), AmbiguousOffset::Gap { .. }) {
        return None;
    }
    ambiguous.earlier().ok()
}

/// Like JavaScript's `Date`: a skipped wall time moves forward, a repeated one
/// takes its first instance.
fn local_instant(zone: &TimeZone, wall: DateTime) -> Result<Timestamp, String> {
    zone.to_ambiguous_timestamp(wall)
        .compatible()
        .map_err(|e| e.to_string())
}

#[derive(Debug)]
pub(crate) enum Recurrence {
    Once {
        at_ms: i64,
    },
    Interval {
        period_ms: i64,
    },
    /// Host local time.
    Hourly {
        minute: i8,
        zone: TimeZone,
    },
    /// Weekly without a stored zone: host local time.
    Weekly {
        days: u64,
        hour: i8,
        minute: i8,
        zone: TimeZone,
    },
    /// Cron, and weekly with a zone.
    Cron {
        cron: Cron,
        zone: TimeZone,
    },
}

fn bounded(value: &Value, min: i64, max: i64) -> Option<i64> {
    value.as_i64().filter(|n| (min..=max).contains(n))
}

impl Recurrence {
    pub(crate) fn parse(value: &Value) -> Result<Self, String> {
        Self::parse_in(value, TimeZone::system)
    }

    fn parse_in(value: &Value, local: impl FnOnce() -> TimeZone) -> Result<Self, String> {
        let invalid = || "Invalid schedule recurrence.".to_owned();
        match value["kind"].as_str() {
            Some("once") => {
                let at = value["runAt"]
                    .as_str()
                    .and_then(|text| text.parse::<Timestamp>().ok())
                    .ok_or_else(invalid)?;
                Ok(Self::Once {
                    at_ms: at.as_millisecond(),
                })
            }
            Some("interval") => {
                let unit_ms = match value["unit"].as_str() {
                    Some("minutes") => 60_000,
                    Some("hours") => 3_600_000,
                    Some("days") => 86_400_000,
                    _ => return Err(invalid()),
                };
                let every = bounded(&value["every"], 1, 999).ok_or_else(invalid)?;
                Ok(Self::Interval {
                    period_ms: every * unit_ms,
                })
            }
            Some("hourly") => {
                let minute = bounded(&value["minute"], 0, 59).ok_or_else(invalid)?;
                Ok(Self::Hourly {
                    minute: i8::try_from(minute).map_err(|_| invalid())?,
                    zone: local(),
                })
            }
            Some("weekly") => {
                let mut days = 0;
                for day in value["days"].as_array().ok_or_else(invalid)? {
                    days |= 1 << bounded(day, 0, 6).ok_or_else(invalid)?;
                }
                let (hour, minute) = value["time"]
                    .as_str()
                    .filter(|time| time.len() == 5)
                    .and_then(|time| time.split_once(':'))
                    .and_then(|(hour, minute)| {
                        let hour: i8 = hour.parse().ok().filter(|h| (0..24).contains(h))?;
                        let minute: i8 = minute.parse().ok().filter(|m| (0..60).contains(m))?;
                        Some((hour, minute))
                    })
                    .ok_or_else(invalid)?;
                if days == 0 {
                    return Err(invalid());
                }
                match value["timeZone"].as_str().map(str::trim) {
                    Some(name) if !name.is_empty() => Ok(Self::Cron {
                        cron: Cron {
                            minutes: 1 << minute,
                            hours: 1 << hour,
                            days: 0,
                            months: 0x1ffe,
                            weekdays: days,
                            any_day: true,
                            any_weekday: false,
                        },
                        zone: time_zone(name)?,
                    }),
                    _ => Ok(Self::Weekly {
                        days,
                        hour,
                        minute,
                        zone: local(),
                    }),
                }
            }
            Some("cron") => {
                let expression = value["expression"].as_str().ok_or_else(invalid)?;
                Ok(Self::Cron {
                    cron: Cron::parse(&normalize_cron(expression))?,
                    zone: time_zone(value["timeZone"].as_str().ok_or_else(invalid)?)?,
                })
            }
            _ => Err(invalid()),
        }
    }

    /// Whether a one-time run already happened at or after its time.
    pub(crate) fn has_fired(&self, last_run_ms: Option<i64>) -> bool {
        matches!(self, Self::Once { at_ms } if last_run_ms.is_some_and(|run| run >= *at_ms))
    }

    /// The first run strictly after `after_ms`; `None` once nothing remains.
    pub(crate) fn next_after(&self, after_ms: i64) -> Result<Option<i64>, String> {
        let after = || Timestamp::from_millisecond(after_ms).map_err(|e| e.to_string());
        match self {
            Self::Once { at_ms } => Ok((*at_ms > after_ms).then_some(*at_ms)),
            Self::Interval { period_ms } => Ok(Some(after_ms.saturating_add(*period_ms))),
            Self::Cron { cron, zone } => cron.next(zone, after()?).map(Some),
            Self::Hourly { minute, zone } => {
                let after = after()?;
                let local = zone.to_datetime(after);
                let mut at = local_instant(zone, local.date().at(local.hour(), *minute, 0, 0))?;
                if at <= after {
                    let next = zone
                        .to_datetime(at)
                        .checked_add(1.hour())
                        .map_err(|e| e.to_string())?;
                    at = local_instant(zone, next)?;
                }
                Ok(Some(at.as_millisecond()))
            }
            Self::Weekly {
                days,
                hour,
                minute,
                zone,
            } => {
                let after = after()?;
                let today = zone.to_datetime(after).date();
                for offset in 0..=7_i64 {
                    let date = today
                        .checked_add(offset.days())
                        .map_err(|e| e.to_string())?;
                    let at = local_instant(zone, date.at(*hour, *minute, 0, 0))?;
                    let weekday = zone.to_datetime(at).date().weekday();
                    if has(*days, weekday.to_sunday_zero_offset()) && at > after {
                        return Ok(Some(at.as_millisecond()));
                    }
                }
                Ok(None)
            }
        }
    }

    /// The run following the one that was due at `scheduled_ms`. Intervals stay
    /// anchored to that time and skip periods that have already passed.
    pub(crate) fn advance(&self, scheduled_ms: i64, after_ms: i64) -> Result<Option<i64>, String> {
        let Self::Interval { period_ms } = self else {
            return self.next_after(after_ms);
        };
        let periods = after_ms
            .saturating_sub(scheduled_ms)
            .div_euclid(*period_ms)
            .saturating_add(1)
            .max(1);
        Ok(Some(
            scheduled_ms.saturating_add(periods.saturating_mul(*period_ms)),
        ))
    }
}

/// Trimmed, with single spaces between fields.
pub(crate) fn normalize_cron(expression: &str) -> String {
    expression.split_whitespace().collect::<Vec<_>>().join(" ")
}
