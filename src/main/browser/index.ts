export { BrowserPanelManager } from "./BrowserPanelManager";
export { BrowserMcpIngress, type BrowserMcpIngressInfo } from "./BrowserMcpIngress";
export {
  ChromeBridgeServer,
  type ChromeBridgeInfo,
} from "@/main/browser-host/external/ChromeBridgeServer";
export {
  ChromeMcpIngress,
  type ChromeMcpIngressInfo,
} from "@/main/browser-host/external/ChromeMcpIngress";
export type { ExternalChromeConnection } from "@/main/browser-host/external/ExternalChromeConnection";
export {
  installPickerProtocolHandler,
  registerPickerProtocolScheme,
} from "./picker/pickerProtocol";
