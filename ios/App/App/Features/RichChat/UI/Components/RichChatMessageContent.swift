import SwiftUI

struct RichChatMessageContent: View {
  let text: String
  let role: PoracodeChatTextRole
  let collapses: Bool
  let rendersMarkdown: Bool
  /// Settled replies render `poracode-html` fences as sandboxed previews.
  let rendersVisuals: Bool
  let isAssistant: Bool
  let supplements: [RichMessageSupplementPresentation]
  let images: [RichImagePresentation]
  let mediaController: RichChatMediaController
  let duration: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      if !text.isEmpty {
        if rendersMarkdown,
          let blocks = RichInlineVisualParser.blocks(for: text, settled: rendersVisuals)
        {
          RichChatInlineVisualBlocksView(blocks: blocks)
        } else if rendersMarkdown {
          RichChatMarkdownView(source: text)
        } else {
          RichChatMessageText(
            text: RichChatAttributedText.presentation(text),
            role: role,
            collapses: collapses
          )
        }
      }
      ForEach(Array(supplements.enumerated()), id: \.offset) { index, supplement in
        RichChatMessageSupplementView(
          supplement: supplement,
          isAssistant: isAssistant,
          findPart: isAssistant ? nil : .supplement(index)
        )
      }
      ForEach(images) { source in
        RichChatImageView(source: source, controller: mediaController)
      }
      if let duration {
        Text(duration)
          .poracodeChatText(.metadata)
          .foregroundStyle(.tertiary)
          .padding(.top, 40)
      }
    }
  }
}
