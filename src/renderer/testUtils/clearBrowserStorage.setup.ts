// Browser test files share one origin, so a store persisted by one file would
// hydrate into the next. Setup files run before the test file imports its stores.
localStorage.clear();
sessionStorage.clear();
