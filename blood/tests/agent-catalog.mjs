// Apply the same inventory to both hydration and live status updates.
// The real host still owns pairing, project writes and the event stream.
export async function projectInventory(page, project) {
  await page.route("**/api/agent-statuses", async (route) => {
    const response = await route.fetch();
    const source = await response.json();
    await route.fulfill({
      response,
      json: { ...source, windows: project(source.windows), wsl: [] },
    });
  });
  await page.routeWebSocket("**/ws?*", (socket) => {
    const server = socket.connectToServer();
    server.onMessage((data) => {
      if (typeof data === "string" && data.includes("agent-statuses")) {
        const packet = JSON.parse(data);
        if (packet.event?.type === "windows-agent-statuses")
          packet.event.statuses = project(packet.event.statuses);
        if (packet.event?.type === "wsl-agent-statuses") packet.event.statuses = [];
        socket.send(JSON.stringify(packet));
      } else socket.send(data);
    });
  });
}
