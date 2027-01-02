internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import WebKit

final class HybridPatchyPage: HybridPatchyPageSpec {
  typealias AllowedChildrenType = Never

  let view = PatchyPageView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var instance = "" { didSet { if instance != oldValue { view.load(url, on: instance) } } }
  var url = "" { didSet { if url != oldValue { view.load(url, on: instance) } } }
  var background = "" { didSet { if background != oldValue { view.setBackground(background) } } }

  func reload() throws { view.reload() }
  func goBack() throws { view.goBack() }

  func setOnNavigation(listener: (any Callback<(PatchyPageNavigation), Void>)?) throws {
    view.onNavigation = listener
  }

  func setOnError(listener: (any Callback<(PatchyPageError), Void>)?) throws {
    view.onError = listener
  }
}

/// The same page as android/…/HybridPatchyPage.kt: keep what each allows, blocks and says in step.
final class PatchyPageView: UIView, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
  var onNavigation: (any Callback<(PatchyPageNavigation), Void>)?
  var onError: (any Callback<(PatchyPageError), Void>)?

  private let webView: WKWebView
  private var observations: [NSKeyValueObservation] = []
  private var instance: URL?
  private var requested: URL?
  private var painted = false
  private var downloads: [ObjectIdentifier: URL] = [:]

  override init(frame: CGRect) {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    configuration.allowsInlineMediaPlayback = true
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init(frame: frame)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    webView.alpha = 0
    // An iPad's home indicator is thin enough to lie over the page. A phone's isn't.
    if UIDevice.current.userInterfaceIdiom == .pad {
      webView.scrollView.contentInsetAdjustmentBehavior = .never
    }
    #if DEBUG
      webView.isInspectable = true
    #endif
    addSubview(webView)
    observations = [
      webView.observe(\.url) { [weak self] _, _ in self?.report() },
      webView.observe(\.title) { [weak self] _, _ in self?.report() },
      webView.observe(\.isLoading) { [weak self] _, _ in self?.report() },
      webView.observe(\.canGoBack) { [weak self] _, _ in self?.report() },
    ]
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  /// Below the bar, whose title is in the app's colors, and down to the screen's bottom edge.
  override func layoutSubviews() {
    super.layoutSubviews()
    webView.frame = bounds.inset(by: UIEdgeInsets(top: safeAreaInsets.top, left: 0, bottom: 0, right: 0))
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }

  /// Loads once both are known, whichever is set first.
  func load(_ address: String, on instanceAddress: String) {
    guard let target = URL(string: address), let home = URL(string: instanceAddress),
      ["https", "http"].contains(home.scheme)
    else { return }
    instance = home
    guard isOwnSite(target) else { return }
    requested = target
    webView.load(URLRequest(url: target))
  }

  func setBackground(_ hex: String) {
    guard let value = Int(hex.dropFirst(), radix: 16) else { return }
    let channel = { (shift: Int) in CGFloat((value >> shift) & 0xff) / 255 }
    // Behind the bar, and everywhere until the page paints.
    backgroundColor = UIColor(red: channel(16), green: channel(8), blue: channel(0), alpha: 1)
  }

  func goBack() { webView.goBack() }

  /// After a failed load the view may hold no page, so ask for the one that failed.
  func reload() {
    if webView.url == nil, let requested {
      webView.load(URLRequest(url: requested))
    } else {
      webView.reload()
    }
  }

  private func report() {
    onNavigation?.callAndForget(
      PatchyPageNavigation(
        url: webView.url?.absoluteString ?? requested?.absoluteString ?? "",
        title: webView.title ?? "",
        loading: webView.isLoading,
        canGoBack: webView.canGoBack))
  }

  // MARK: - Navigation

  /// The addresses this view may show: Patchy's own, and the two beside it its sign-in runs on
  /// (accounts.patchyhq.com and clerk.patchyhq.com beside cloud.patchyhq.com).
  private func isOwnSite(_ url: URL) -> Bool {
    if url.absoluteString == "about:blank" { return true }
    guard let instance, let own = instance.host?.lowercased(), let host = url.host?.lowercased(),
      url.scheme?.lowercased() == instance.scheme?.lowercased()
    else { return false }
    if host == own { return url.port == instance.port }
    let labels = own.split(separator: ".")
    guard labels.count > 2 else { return false }
    let parent = labels.dropFirst().joined(separator: ".")
    return url.port == nil && ["accounts.\(parent)", "clerk.\(parent)"].contains(host)
  }

  /// Hands an address to the system: a web page to the browser, else only mail, phone and messages.
  private func openOutside(_ url: URL) {
    guard ["http", "https", "mailto", "tel", "sms"].contains(url.scheme?.lowercased() ?? "") else {
      return
    }
    UIApplication.shared.open(url)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    if action.shouldPerformDownload { return decisionHandler(.download) }
    let scheme = url.scheme?.lowercased() ?? ""
    let isWeb = ["http", "https", "about", "blob", "data"].contains(scheme)
    // A frame inside a page may show another site; a new window is decided when it is asked for.
    if isWeb, action.targetFrame?.isMainFrame != true { return decisionHandler(.allow) }
    // The page itself stays on Patchy, through every redirect.
    if isWeb, isOwnSite(url) { return decisionHandler(.allow) }
    // Only a link the person taps in the page itself leaves the app.
    if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame {
      openOutside(url)
    } else if scheme.hasPrefix("http") {
      sayBlocked(url)
    }
    decisionHandler(.cancel)
  }

  /// Says why a page went nowhere: signing in with Google leaves for a site this view won't show.
  private func sayBlocked(_ url: URL) {
    guard let presenter, let host = url.host else { return }
    let signingIn = webView.url?.host?.hasPrefix("accounts.") == true
    let alert = UIAlertController(
      title: "\(host) doesn’t open in this app.",
      message: signingIn ? "Sign in with an email code." : nil, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default))
    presenter.present(alert, animated: true)
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
  ) {
    decisionHandler(response.canShowMIMEType ? .allow : .download)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    guard !painted else { return }
    painted = true
    UIView.animate(withDuration: 0.15, delay: 0.05, options: [.curveEaseOut, .allowUserInteraction]) {
      webView.alpha = 1
    }
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
  ) {
    fail(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    fail(error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reload() }

  private func fail(_ error: Error) {
    let error = error as NSError
    // A cancelled load, or one that became a download or left for the browser, isn't a failure.
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
    if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
    onError?.callAndForget(
      PatchyPageError(
        description: error.localizedDescription,
        offline: error.code == NSURLErrorNotConnectedToInternet))
  }

  // MARK: - Windows, dialogs and downloads

  /// A page asking for a new window: one of Patchy's own opens here, any other in the browser.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    guard let url = action.request.url else { return nil }
    if isOwnSite(url) {
      webView.load(action.request)
    } else if action.sourceFrame.isMainFrame,
      // WebKit asks only after a tap, so a tool's button may open a web page, but not place a call.
      action.navigationType == .linkActivated || url.scheme?.lowercased().hasPrefix("http") == true
    {
      openOutside(url)
    }
    return nil
  }

  /// Who is asking, so a page's dialog never reads as the app's own.
  private func site(_ frame: WKFrameInfo) -> String { frame.securityOrigin.host }

  private var presenter: UIViewController? {
    var controller = window?.rootViewController
    while let next = controller?.presentedViewController { controller = next }
    return controller
  }

  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void
  ) {
    guard let presenter else { return completionHandler() }
    let alert = UIAlertController(title: site(frame), message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
    presenter.present(alert, animated: true)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
  ) {
    guard let presenter else { return completionHandler(false) }
    let alert = UIAlertController(title: site(frame), message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
    alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
    presenter.present(alert, animated: true)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (String?) -> Void
  ) {
    guard let presenter else { return completionHandler(nil) }
    let alert = UIAlertController(title: site(frame), message: prompt, preferredStyle: .alert)
    alert.addTextField { $0.text = defaultText }
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
    alert.addAction(
      UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
        completionHandler(alert?.textFields?.first?.text)
      })
    presenter.present(alert, animated: true)
  }

  func webView(
    _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func webView(
    _ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
    completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
  ) {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appendingPathComponent(suggestedFilename)
    downloads[ObjectIdentifier(download)] = file
    completionHandler(file)
  }

  /// A finished download goes to the system's share sheet, which can save it to Files.
  func downloadDidFinish(_ download: WKDownload) {
    guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)), let presenter else {
      return
    }
    let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    share.popoverPresentationController?.sourceView = self
    share.popoverPresentationController?.sourceRect = CGRect(
      x: bounds.midX, y: bounds.midY, width: 1, height: 1)
    presenter.present(share, animated: true)
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    downloads.removeValue(forKey: ObjectIdentifier(download))
    fail(error)
  }
}
