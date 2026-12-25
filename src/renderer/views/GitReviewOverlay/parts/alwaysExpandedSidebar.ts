/** `SidebarContext` value for the Git panel, which has no collapsible sidebar. */
export const alwaysExpandedSidebar = {
  isCollapsed: false,
  isOverlay: false,
  closingOverlay: false,
  collapse: () => {},
  expand: () => {},
};
