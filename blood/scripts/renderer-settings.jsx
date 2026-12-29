// The isolated renderer never subscribes to a real host store. The
// selector and both appearance values are exercised by production views.
import { createContext, useContext } from "react";

const defaults = Object.freeze({ colorfulProjectBadges: false, usageDisplayMode: "used" });
const Settings = createContext(defaults);
export function useSharedSettings(selector) {
  return selector(useContext(Settings));
}

export function RemainingUsage({ children }) {
  return (
    <Settings.Provider value={{ ...defaults, usageDisplayMode: "remaining" }}>
      {children}
    </Settings.Provider>
  );
}

export function ColorfulBadges({ children }) {
  return (
    <Settings.Provider value={{ ...defaults, colorfulProjectBadges: true }}>
      {children}
    </Settings.Provider>
  );
}
