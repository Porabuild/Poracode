import SwiftUI

enum ProjectEntryEditor: Identifiable {
  case create(parentPath: String, type: AdvancedProjectEntryType, value: String = "")
  case rename(ProjectWorkspaceEntry, value: String? = nil)
  case move(ProjectWorkspaceEntry, value: String = "")

  var id: String {
    switch self {
    case .create(let parentPath, let type, _): "create:\(parentPath):\(type.rawValue)"
    case .rename(let entry, _): "rename:\(entry.path)"
    case .move(let entry, _): "move:\(entry.path)"
    }
  }

  var value: String {
    get {
      switch self {
      case .create(_, _, let value), .move(_, let value): value
      case .rename(let entry, let value): value ?? entry.name
      }
    }
    set {
      switch self {
      case .create(let parentPath, let type, _):
        self = .create(parentPath: parentPath, type: type, value: newValue)
      case .rename(let entry, _):
        self = .rename(entry, value: newValue)
      case .move(let entry, _):
        self = .move(entry, value: newValue)
      }
    }
  }

  var title: String {
    switch self {
    case .create: AdvancedOperationsStrings.action(.createProjectEntry)
    case .rename: ThreadLifecycleStrings.rename
    case .move: ThreadLifecycleStrings.moveToWorktreeConfirm
    }
  }

  var fieldLabel: String {
    switch self {
    case .move: AdvancedOperationsStrings.field(.nextParentPath)
    default: AdvancedOperationsStrings.field(.nextName)
    }
  }

  var actionLabel: String {
    switch self {
    case .create: AdvancedOperationsStrings.confirm
    case .rename: ThreadLifecycleStrings.rename
    case .move: ThreadLifecycleStrings.moveToWorktreeConfirm
    }
  }

  var canSubmit: Bool {
    if case .move = self { return true }
    return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  func submission(selectedPath: String?) -> (mutation: ProjectWorkspaceEntryMutation, openPath: String?)? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if case .move = self {
      // An empty parent path explicitly means the project root.
    } else if trimmed.isEmpty {
      return nil
    }
    switch self {
    case .create(let parentPath, let type, _):
      let path = parentPath.isEmpty ? trimmed : "\(parentPath)/\(trimmed)"
      return (.create(path: path, type: type), type == .file ? path : nil)
    case .rename(let entry, _):
      let parent = ProjectWorkspacePath.parent(of: entry.path) ?? ""
      let nextPath = parent.isEmpty ? trimmed : "\(parent)/\(trimmed)"
      return (
        .rename(path: entry.path, nextName: trimmed),
        selectedPath == entry.path && entry.type == .file ? nextPath : nil
      )
    case .move(let entry, _):
      let name = entry.path.split(separator: "/").last.map(String.init) ?? entry.path
      let nextPath = trimmed.isEmpty ? name : "\(trimmed)/\(name)"
      return (
        .move(path: entry.path, nextParentPath: trimmed.isEmpty ? nil : trimmed),
        selectedPath == entry.path && entry.type == .file ? nextPath : nil
      )
    }
  }

  static func absolutePath(for relativePath: String, in location: ProjectLocation?) -> String {
    guard let location else { return relativePath }
    switch location {
    case .windows(let root, _):
      let separator = root.hasSuffix("\\") || root.hasSuffix("/") ? "" : "\\"
      return "\(root)\(separator)\(relativePath.replacingOccurrences(of: "/", with: "\\"))"
    case .wsl(_, let root, _, _), .posix(let root, _):
      let separator = root.hasSuffix("/") ? "" : "/"
      return "\(root)\(separator)\(relativePath)"
    }
  }
}
