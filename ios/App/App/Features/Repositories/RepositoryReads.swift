import Foundation

/// Reads something of every repository, a few at a time: a project can have a hundred.
enum RepositoryReads {
  static let maximumConcurrent = 4

  @MainActor
  static func each<Item: Sendable>(
    _ items: [Item], _ read: @escaping @MainActor @Sendable (Item) async -> Void
  ) async {
    await withTaskGroup(of: Void.self) { group in
      var waiting = items.makeIterator()
      for _ in 0..<maximumConcurrent {
        guard let item = waiting.next() else { break }
        group.addTask { await read(item) }
      }
      while await group.next() != nil {
        if let item = waiting.next() { group.addTask { await read(item) } }
      }
    }
  }
}
