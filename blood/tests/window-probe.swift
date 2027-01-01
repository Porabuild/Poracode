import Cocoa
import CoreGraphics

// Only target the child PID passed by the owner. Never search by app name,
// send global keystrokes or fall back to a desktop screenshot.
let args = CommandLine.arguments
guard args.count >= 3, let pid = Int32(args[1]), pid > 1,
      let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
      CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else {
    FileHandle.standardError.write(Data("Live chrome requires the mock process, Screen Recording and Accessibility.\n".utf8))
    exit(1)
}
let owner = AXUIElementCreateApplication(pid)
AXUIElementSetAttributeValue(owner, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
app.activate(options: [.activateAllWindows])
var focused: CFTypeRef?
if AXUIElementCopyAttributeValue(owner, kAXMainWindowAttribute as CFString, &focused) == .success,
   let value = focused, CFGetTypeID(value) == AXUIElementGetTypeID() {
    AXUIElementPerformAction(value as! AXUIElement, kAXRaiseAction as CFString)
}
Thread.sleep(forTimeInterval: 0.45)
guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                            kCGNullWindowID) as? [[String: Any]] else { exit(1) }
let owned = list.filter {
    guard $0[kCGWindowOwnerPID as String] as? Int32 == pid,
          $0[kCGWindowLayer as String] as? Int == 0,
          let box = $0[kCGWindowBounds as String] as? [String: Double],
          let w = box["Width"], let h = box["Height"] else { return false }
    return w >= 890 && h >= 500
}
guard owned.count == 1, let row = owned.first,
      let id = row[kCGWindowNumber as String] as? UInt32,
      let bounds = row[kCGWindowBounds as String] as? [String: Double] else {
    FileHandle.standardError.write(Data("Expected one visible mock window.\n".utf8))
    exit(1)
}
if args[2] == "resize" {
    var value: CFTypeRef?
    guard args.count == 5, let width = Double(args[3]), let height = Double(args[4]),
          AXUIElementCopyAttributeValue(owner, kAXMainWindowAttribute as CFString, &value) == .success,
          let main = value, CFGetTypeID(main) == AXUIElementGetTypeID() else { exit(1) }
    var size = CGSize(width: width, height: height)
    guard let axSize = AXValueCreate(.cgSize, &size),
          AXUIElementSetAttributeValue(main as! AXUIElement, kAXSizeAttribute as CFString, axSize) == .success else { exit(1) }
}
let object: [String: Any] = ["id": id, "bounds": bounds]
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: object))
