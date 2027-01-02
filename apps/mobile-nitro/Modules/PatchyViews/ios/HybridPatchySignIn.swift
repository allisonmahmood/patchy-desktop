internal import AuthenticationServices
internal import Foundation
internal import Network
internal import NitroModules
internal import UIKit

final class HybridPatchySignIn: HybridPatchySignInSpec {
  func open(page: String, redirectUri: String, state: String) throws -> any Promise<String?> {
    guard let page = URL(string: page), let redirect = URL(string: redirectUri),
      let port = redirect.port.flatMap({ UInt16(exactly: $0) }).flatMap(NWEndpoint.Port.init(rawValue:))
    else { throw RuntimeError("The sign-in page's address can't be opened.") }
    return .async { @MainActor in
      let attempt = SignInAttempt(page: page, redirect: redirect, port: port, state: state)
      self.attempt = attempt
      if self.cancelled { attempt.cancel() }
      return try await attempt.run()
    }
  }

  func cancel() throws {
    Task { @MainActor in
      cancelled = true
      attempt?.cancel()
    }
  }

  @MainActor private var attempt: SignInAttempt?
  @MainActor private var cancelled = false
}

/// One sign-in page and the loopback listener that waits for its answer. Both end together. What counts as
/// an answer is the same in android/…/HybridPatchySignIn.kt: change both.
@MainActor
private final class SignInAttempt: NSObject, ASWebAuthenticationPresentationContextProviding {
  private static let longestRequest = 32 * 1024

  private let page: URL
  private let redirect: URL
  private let port: NWEndpoint.Port
  private let state: String
  private var listeners: [NWListener] = []
  /// Accepted and not yet answered: a browser can open one early and never send a request on it.
  private var unanswered: [ObjectIdentifier: NWConnection] = [:]
  private var rebinding = false
  private var session: ASWebAuthenticationSession?
  private var window: UIWindow?
  private var answer: CheckedContinuation<String?, Error>?
  private var cancelled = false

  init(page: URL, redirect: URL, port: NWEndpoint.Port, state: String) {
    self.page = page
    self.redirect = redirect
    self.port = port
    self.state = state
  }

  func run() async throws -> String? {
    defer { stopListening() }
    try await listen()
    window = try await settledWindow()
    if cancelled { return nil }
    let resumed = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      Task { @MainActor in await self?.listenAgain() }
    }
    defer { NotificationCenter.default.removeObserver(resumed) }
    return try await withCheckedThrowingContinuation { continuation in
      answer = continuation
      // No scheme: a loopback answer reaches the listener, never this handler, which then only says
      // that the browser closed.
      let session = ASWebAuthenticationSession(url: page, callbackURLScheme: nil) { [weak self] _, error in
        Task { @MainActor in
          let closed = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
          self?.finish(error.map { closed ? .success(nil) : .failure($0) } ?? .success(nil))
        }
      }
      session.presentationContextProvider = self
      self.session = session
      if !session.start() { finish(.failure(RuntimeError("The sign-in page couldn't open."))) }
    }
  }

  func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
    window ?? ASPresentationAnchor()
  }

  func cancel() {
    cancelled = true
    finish(.success(nil))
  }

  private func finish(_ result: Result<String?, Error>) {
    guard let answer else { return }
    self.answer = nil
    session?.cancel()
    answer.resume(with: result)
  }

  /// The browser can't open over a sheet that is still sliding.
  private func settledWindow() async throws -> UIWindow {
    for _ in 0..<60 {
      let window = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .first { $0.activationState == .foregroundActive }?.keyWindow
      if let window {
        var top = window.rootViewController
        while let next = top?.presentedViewController { top = next }
        if top?.isBeingPresented != true, top?.isBeingDismissed != true { return window }
      }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    throw RuntimeError("Patchy isn't in front.")
  }

  // MARK: The listener

  /// Loopback only, and the port is ours alone: no other app can share it or take the answer.
  private func listen() async throws {
    let hosts: [NWEndpoint.Host] =
      redirect.host == "localhost" ? [.ipv4(.loopback), .ipv6(.loopback)] : [.ipv4(.loopback)]
    for host in hosts {
      let parameters = NWParameters.tcp
      parameters.requiredLocalEndpoint = .hostPort(host: host, port: port)
      let listener = try NWListener(using: parameters)
      listeners.append(listener)
      listener.newConnectionHandler = { [weak self] connection in
        connection.start(queue: .main)
        MainActor.assumeIsolated {
          guard let self else { return connection.cancel() }
          self.unanswered[ObjectIdentifier(connection)] = connection
          self.read(connection, after: Data())
        }
      }
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        var starting: CheckedContinuation<Void, Error>? = continuation
        listener.stateUpdateHandler = { [weak self] state in
          switch state {
          case .ready: starting?.resume()
          case .failed(let error), .waiting(let error):
            // iOS can say so only after the app is back in front.
            if starting == nil { Task { @MainActor in await self?.listenAgain() } }
            starting?.resume(throwing: error)
          case .cancelled: starting?.resume(throwing: CancellationError())
          default: return
          }
          starting = nil
        }
        listener.start(queue: .main)
      }
    }
  }

  /// iOS can take a suspended app's sockets away, say while the person fetched a code from their mail.
  private func listenAgain() async {
    let lost = listeners.contains { if case .ready = $0.state { false } else { true } }
    let inFront = UIApplication.shared.applicationState == .active
    guard answer != nil, lost, inFront, !rebinding else { return }
    rebinding = true
    defer { rebinding = false }
    var failure: Error?
    // The old socket can take a moment to let the port go.
    for _ in 0..<20 where answer != nil {
      stopListening()
      do { return try await listen() } catch { failure = error }
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
    // Nothing would hear the page's answer, so the app offers to paste it instead.
    if let failure { finish(.failure(failure)) }
  }

  private func stopListening() {
    listeners.forEach { $0.cancel() }
    listeners = []
    unanswered.values.forEach { $0.cancel() }
    unanswered = [:]
  }

  private func read(_ connection: NWConnection, after start: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: Self.longestRequest) {
      [weak self] data, _, ended, error in
      MainActor.assumeIsolated {
        let request = start + (data ?? Data())
        guard let self, error == nil, request.count <= Self.longestRequest else {
          return connection.cancel()
        }
        if request.range(of: Data("\r\n\r\n".utf8)) != nil {
          self.reply(to: connection, request: String(decoding: request, as: UTF8.self))
        } else if ended {
          connection.cancel()
        } else {
          self.read(connection, after: request)
        }
      }
    }
  }

  /// Anything but this sign-in's own answer is turned away, and the wait goes on.
  private func reply(to connection: NWConnection, request: String) {
    unanswered[ObjectIdentifier(connection)] = nil
    let line = request.prefix { !$0.isNewline }.split(separator: " ")
    let target = line.count == 3 && line[0] == "GET" ? String(line[1]) : ""
    let ours = isAnswer(target)
    let body = ours ? "Signed in. Go back to Patchy." : "This isn't the sign-in Patchy is waiting for."
    let response = [
      "HTTP/1.1 \(ours ? "200 OK" : "404 Not Found")",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Length: \(body.utf8.count)",
      "Cache-Control: no-store",
      "Referrer-Policy: no-referrer",
      "Connection: close",
      "", body,
    ].joined(separator: "\r\n")
    connection.send(
      content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
    if ours, let address = URL(string: target, relativeTo: redirect)?.absoluteString {
      finish(.success(address))
    }
  }

  private func isAnswer(_ target: String) -> Bool {
    guard target.hasPrefix("/"), var address = URLComponents(string: target),
      address.path == redirect.path
    else { return false }
    // A form-encoded query writes a space as a plus.
    address.percentEncodedQuery = address.percentEncodedQuery?
      .replacingOccurrences(of: "+", with: "%20")
    return address.queryItems?.filter { $0.name == "state" }.map(\.value) == [state]
  }
}
