import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"

// poracode: dialogs render outside PluginProvider, where a slot would throw.
test("the status dialog shows plugin rows", async () => {
  await using plugin = await copyPlugin("dialog-status")
  await using setup = await createAppFixture({ config: { animations: false, plugins: [plugin.directory] } })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Plugin ready"))
  await setup.mockInput.typeText("/status")
  await setup.waitForFrame((frame) => frame.includes("View status"))
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((value) => value.includes("No MCP servers"))
  expect(frame ?? setup.captureCharFrame()).toContain("2 repositories")
})
