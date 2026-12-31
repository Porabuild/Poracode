const { app, BrowserWindow } = require("electron");
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: Number(process.env.KIT_WIDTH),
      height: Number(process.env.KIT_HEIGHT),
      useContentSize: true,
      show: false,
      frame: false,
      webPreferences: {
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const first = new URL(process.env.KIT_URL);
    if (first.hostname !== "127.0.0.1" || first.protocol !== "http:")
      throw Error("Expected loopback");
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.session.webRequest.onBeforeRequest((details, complete) => {
      const target = new URL(details.url);
      complete({ cancel: target.origin !== first.origin && target.protocol !== "data:" });
    });
    await win.loadURL(first.href);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
app.on("window-all-closed", () => app.quit());
