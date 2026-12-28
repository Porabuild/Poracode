// Device settings share a document with unrelated data. Compare and
// replace only the requested entries, preserving intervening edits.
const key = "poracode-shared-settings";
const fields = ["providerConfigs", "providerModelPreferences", "lastPresentationModeByAgent"];
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (map, name) => (map && Object.hasOwn(map, name) ? map[name] : undefined);

export function composerValues(source) {
  return Object.fromEntries(
    fields.filter((name) => Object.hasOwn(source, name)).map((name) => [name, source[name]]),
  );
}

export function saveComposerEntries(change, latest, port) {
  let ok = false;
  let current;
  try {
    const { entry, base, patch } = change;
    if (
      typeof entry !== "string" ||
      !entry ||
      ["prototype", "constructor", "__proto__"].includes(entry) ||
      !record(base) ||
      !record(patch) ||
      !Object.keys(patch).length
    )
      throw Error("Invalid composer preference");
    current = latest();
    const updated = { ...current };
    for (const [name, value] of Object.entries(patch)) {
      if (
        !fields.includes(name) ||
        (name === "lastPresentationModeByAgent"
          ? !["gui", "terminal"].includes(value)
          : !record(value))
      ) {
        throw Error("Invalid entry");
      }
      const map = own(current, name);
      if (
        (map !== undefined && !record(map)) ||
        (JSON.stringify(own(map, entry)) ?? "") !== own(base, name)
      ) {
        throw Error("Stale settings");
      }
      updated[name] = { ...map, [entry]: value };
    }
    const saved = JSON.stringify(updated);
    if (new TextEncoder().encode(JSON.stringify(composerValues(updated))).length > 4194304)
      throw Error("Preference limit");
    localStorage.setItem(key, saved);
    current = latest();
    ok = Object.entries(patch).every(
      ([name, value]) => JSON.stringify(own(own(current, name), entry)) === JSON.stringify(value),
    );
  } catch {
    // Preserve the last known selection when storage denied access.
  }
  port.deviceReply(change.revision, ok, current ? JSON.stringify(composerValues(current)) : "");
}
