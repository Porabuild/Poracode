import PDFKit
import SwiftUI
import UIKit

struct ProjectFileDetailView: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.poracodeEmbeddedInInspector) private var embeddedInInspector
  @Environment(\.richChatInspectorVisible) private var inspectorVisible
  @Bindable var controller: ProjectFileWorkspaceController
  @Binding var editor: ProjectWorkspaceEditorState

  let selectedEntry: ProjectWorkspaceEntry?
  var selectedLine: Int? = nil
  var showsEmptyTitle = true
  let access: ProjectWorkspaceAccessState
  let onDiscard: () -> Void
  let onSave: () -> Void
  let onReload: () -> Void

  @State private var showsFindReplace = false
  @State private var findQuery = ""
  @State private var replaceQuery = ""
  @State private var decodedBinaryMedia: DecodedBinaryMedia?
  @State private var decodedBinaryKey: BinaryMediaKey?

  private struct BinaryMediaKey: Equatable, Sendable {
    let path: String
    let base64: String?
  }

  private enum DecodedBinaryMedia: @unchecked Sendable {
    case pdf(PDFDocument)
    case image(UIImage)
    case none
  }

  var body: some View {
    Group {
      if let selectedEntry {
        selectedFile(selectedEntry)
      } else {
        ContentUnavailableView {
          Label(ProjectWorkspaceStrings.selectFile, systemImage: "doc.text.magnifyingglass")
        } description: {
          Text(ProjectWorkspaceStrings.selectFileDescription)
        }
      }
    }
    .navigationTitle(selectedEntry?.name ?? (showsEmptyTitle ? ProjectWorkspaceStrings.files : ""))
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { editorToolbar }
    .nativeCommands(identity: selectedEntry?.path ?? "files", context: [
      "editorSurfaceOpen": .bool(isSurfaceActive && selectedEntry != nil),
      "markdownActive": .bool(isSurfaceActive && canPreviewMarkdown),
    ], actions: [
      "editor.save": .init(enabled: isSurfaceActive && canSave) { _ in onSave() },
      "editor.toggle-markdown-preview": .init(enabled: isSurfaceActive && canPreviewMarkdown) { _ in editor.showsMarkdownPreview.toggle() },
    ])
    .poracodeTopBar {
      VStack(spacing: 0) {
        if showsFindReplace && canFindReplace {
          EditorFindReplaceBar(
            query: $findQuery,
            replacement: $replaceQuery,
            matchCount: findMatchCount,
            onReplaceAll: replaceAllMatches,
            onClose: {
              showsFindReplace = false
              findQuery = ""
              replaceQuery = ""
            }
          )
        }
        if controller.fileWritePath == selectedEntry?.path,
          case .failed(let failure) = controller.fileWrite.loadState,
          ProjectWorkspaceSaveRecovery.classify(failure) == .none
        {
          saveFailure(failure)
        }
      }
    }
    .onChange(of: selectedEntry?.path) { _, _ in
      showsFindReplace = false
      findQuery = ""
      replaceQuery = ""
      decodedBinaryMedia = nil
      decodedBinaryKey = nil
    }
    .task(id: binaryPreviewKey) {
      guard let key = binaryPreviewKey, let encoded = key.base64, !encoded.isEmpty else {
        decodedBinaryMedia = nil
        decodedBinaryKey = nil
        return
      }
      if decodedBinaryKey == key { return }
      let path = key.path
      let decoded: DecodedBinaryMedia = await Task.detached(priority: .userInitiated) {
        guard let data = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters),
          !data.isEmpty
        else { return .none }
        let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
        if ext == "pdf", let document = PDFDocument(data: data) {
          return .pdf(document)
        }
        if let image = UIImage(data: data) {
          return .image(image)
        }
        return .none
      }.value
      guard !Task.isCancelled else { return }
      decodedBinaryKey = key
      decodedBinaryMedia = decoded
    }
  }

  private var binaryPreviewKey: BinaryMediaKey? {
    guard let entry = selectedEntry,
      let result = controller.fileRead.value,
      result.path == entry.path,
      result.status == .binary
    else { return nil }
    return BinaryMediaKey(path: result.path, base64: result.contentBase64)
  }

  @ViewBuilder
  private func selectedFile(_ entry: ProjectWorkspaceEntry) -> some View {
    switch controller.fileRead.loadState {
    case .idle, .loading:
      ProjectWorkspaceLoadingView()
    case .failed(let failure):
      ProjectWorkspaceFailureView(failure: failure, retry: onReload)
    case .loaded, .empty:
      if let result = controller.fileRead.value, result.path == entry.path {
        fileContent(result)
      } else {
        ProjectWorkspaceLoadingView()
      }
    }
  }

  @ViewBuilder
  private func fileContent(_ result: ProjectFileReadResult) -> some View {
    switch result.status {
    case .ready:
      if isMarkdown, editor.showsMarkdownPreview {
        markdownPreview(editor.previewContent(for: result))
      } else if access.permitsWrite {
        editableContent
      } else if let selectedLine {
        ProjectLinkedTextEditor(text: .constant(result.content ?? ""), line: selectedLine, isEditable: false)
      } else {
        readOnlyContent(result.content ?? "")
      }
    case .binary:
      if decodedBinaryKey == BinaryMediaKey(path: result.path, base64: result.contentBase64),
        let media = decodedBinaryMedia
      {
        switch media {
        case .pdf(let document):
          ProjectPDFPreviewView(document: document)
            .accessibilityIdentifier("native-e2e.project-file.pdf-preview")
        case .image(let image):
          ProjectImagePreviewView(image: image, title: selectedEntry?.name ?? result.path)
            .accessibilityIdentifier("native-e2e.project-file.image-preview")
        case .none:
          unavailableFile(
            ProjectWorkspaceStrings.binaryFile,
            description: ProjectWorkspaceStrings.binaryFileDescription,
            systemImage: "doc.zipper"
          )
        }
      } else if result.contentBase64?.isEmpty == false {
        ProjectWorkspaceLoadingView()
      } else {
        unavailableFile(
          ProjectWorkspaceStrings.binaryFile,
          description: ProjectWorkspaceStrings.binaryFileDescription,
          systemImage: "doc.zipper"
        )
      }
    case .tooLarge:
      unavailableFile(
        ProjectWorkspaceStrings.largeFile,
        description: ProjectWorkspaceStrings.largeFileDescription,
        systemImage: "doc.badge.ellipsis"
      )
    case .unsupported:
      unavailableFile(
        ProjectWorkspaceStrings.unsupportedFile,
        description: ProjectWorkspaceStrings.unsupportedFileDescription,
        systemImage: "doc.questionmark"
      )
    }
  }

  private var editableContent: some View {
    ProjectLinkedTextEditor(text: $editor.draft, line: selectedLine, isEditable: true)
      .padding(.horizontal, 8)
  }

  private func readOnlyContent(_ content: String) -> some View {
    ScrollView([.horizontal, .vertical]) {
      Text(content)
        .font(.system(.body, design: .monospaced))
        .textSelection(.enabled)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityLabel(ProjectWorkspaceStrings.fileContentsLabel)
        .padding()
    }
  }

  private func markdownPreview(_ content: String) -> some View {
    ScrollView {
      Text(markdown(content))
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .padding()
        .poracodeReadableWidth(760)
        .accessibilityLabel(ProjectWorkspaceStrings.fileContentsLabel)
    }
  }

  private func markdown(_ content: String) -> AttributedString {
    (try? AttributedString(
      markdown: content,
      options: .init(interpretedSyntax: .full)
    )) ?? AttributedString(content)
  }

  private func unavailableFile(
    _ title: String,
    description: String,
    systemImage: String
  ) -> some View {
    ContentUnavailableView {
      Label(title, systemImage: systemImage)
    } description: {
      Text(description)
    }
  }

  @ToolbarContentBuilder
  private var editorToolbar: some ToolbarContent {
    if selectedEntry != nil {
      ToolbarItemGroup(placement: .topBarTrailing) {
        if access.permitsWrite {
          let title = isSavingSelectedFile ? ProjectWorkspaceStrings.saving : ProjectWorkspaceStrings.save
          editorToolbarButton(
            title,
            systemImage: isSavingSelectedFile ? "hourglass" : "square.and.arrow.down",
            isEnabled: canSave,
            action: onSave
          )
          .accessibilityLabel(title)
          .accessibilityIdentifier("native-e2e.project-file.save")
        }
        if canFindReplace {
          editorToolbarButton(
            ProjectWorkspaceStrings.findAndReplace,
            systemImage: "magnifyingglass"
          ) {
            showsFindReplace.toggle()
          }
          .accessibilityIdentifier("native-e2e.project-file.find-replace")
        }
        if canPreviewMarkdown {
          editorToolbarButton(
            editor.showsMarkdownPreview
              ? ProjectWorkspaceStrings.editSource
              : ProjectWorkspaceStrings.previewMarkdown,
            systemImage: editor.showsMarkdownPreview ? "chevron.left.forwardslash.chevron.right" : "eye"
          ) {
            editor.showsMarkdownPreview.toggle()
          }
          .accessibilityIdentifier("native-e2e.project-file.preview")
        }
        if access.permitsWrite && editor.isDirty {
          editorToolbarButton(ProjectWorkspaceStrings.discard, systemImage: "arrow.uturn.backward",
            isEnabled: !isSavingSelectedFile, action: onDiscard)
          .accessibilityIdentifier("native-e2e.project-file.discard")
        }
      }
    }
  }

  private func editorToolbarButton(
    _ title: String, systemImage: String, isEnabled: Bool = true, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Label {
        Text(title)
      } icon: {
        Image.poracodeToolbarSymbol(systemImage, colorScheme: colorScheme, isEnabled: isEnabled)
      }
    }
    .disabled(!isEnabled)
  }

  private var isMarkdown: Bool {
    guard let name = selectedEntry?.name.lowercased() else { return false }
    return name.hasSuffix(".md") || name.hasSuffix(".mdx") || name.hasSuffix(".markdown")
      || name.hasSuffix(".mdown")
  }

  private var canPreviewMarkdown: Bool {
    isMarkdown && controller.fileRead.value?.path == selectedEntry?.path && controller.fileRead.value?.status == .ready
  }

  private var canSave: Bool {
    access.permitsWrite && selectedEntry?.path == editor.path && editor.canSave
      && controller.fileRead.loadState == .loaded && controller.fileWrite.loadState != .loading
      && controller.fileRead.value?.path == editor.path && controller.fileRead.value?.status == .ready
  }

  private var isSavingSelectedFile: Bool {
    controller.fileWritePath == selectedEntry?.path && controller.fileWrite.loadState == .loading
  }

  private var canFindReplace: Bool {
    access.permitsWrite && !editor.showsMarkdownPreview
      && controller.fileRead.value?.path == selectedEntry?.path
      && controller.fileRead.value?.status == .ready
  }

  private var findMatchCount: Int {
    guard !findQuery.isEmpty else { return 0 }
    var count = 0
    var range = editor.draft.startIndex..<editor.draft.endIndex
    while let found = editor.draft.range(of: findQuery, options: .caseInsensitive, range: range) {
      count += 1
      range = found.upperBound..<editor.draft.endIndex
    }
    return count
  }

  private func replaceAllMatches() {
    guard !findQuery.isEmpty, findMatchCount > 0 else { return }
    editor.draft = editor.draft.replacingOccurrences(
      of: findQuery,
      with: replaceQuery,
      options: .caseInsensitive
    )
  }

  private var isSurfaceActive: Bool { !embeddedInInspector || inspectorVisible }

  private func saveFailure(_ failure: ProjectOperationFailure) -> some View {
    PoracodeNoticeBanner(
      message: ProjectWorkspaceStrings.failureMessage(failure),
      tone: .error,
      actionTitle: canSave ? ProjectWorkspaceStrings.retry : nil,
      action: canSave ? onSave : nil
    )
    .padding(.horizontal)
    .padding(.vertical, 8)
  }
}

private struct ProjectImagePreviewView: View {
  let image: UIImage
  let title: String
  @State private var scale: CGFloat = 1
  @State private var lastScale: CGFloat = 1

  var body: some View {
    GeometryReader { geometry in
      ScrollView([.horizontal, .vertical]) {
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .frame(
            width: max(geometry.size.width - 32, 1) * scale,
            height: max(geometry.size.height - 32, 1) * scale
          )
          .frame(
            minWidth: geometry.size.width,
            minHeight: geometry.size.height,
            alignment: .center
          )
          .accessibilityLabel(title)
      }
      .gesture(
        MagnifyGesture()
          .onChanged { value in
            scale = min(max(lastScale * value.magnification, 1), 6)
          }
          .onEnded { _ in
            lastScale = scale
          }
      )
      .onTapGesture(count: 2) {
        withAnimation(.easeInOut(duration: 0.2)) {
          scale = scale > 1.05 ? 1 : 2.5
          lastScale = scale
        }
      }
    }
  }
}

private struct ProjectPDFPreviewView: UIViewRepresentable {
  let document: PDFDocument

  func makeUIView(context: Context) -> PDFView {
    let view = PDFView()
    view.autoScales = true
    view.displayMode = .singlePageContinuous
    view.displayDirection = .vertical
    view.backgroundColor = .clear
    view.document = document
    return view
  }

  func updateUIView(_ uiView: PDFView, context: Context) {
    if uiView.document !== document {
      uiView.document = document
    }
  }
}
