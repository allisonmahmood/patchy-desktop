internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridPatchyDateField: HybridPatchyDateFieldSpec {
  typealias AllowedChildrenType = Never

  let view = PatchyDateFieldView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var mode = "time" { didSet { if mode != oldValue { view.setMode(mode) } } }
  var value = "" { didSet { if value != oldValue { view.show(value) } } }
  var dark = false { didSet { view.overrideUserInterfaceStyle = dark ? .dark : .light } }

  var locale = "" { didSet { if locale != oldValue { view.setLocale(locale) } } }

  func setOnChange(listener: (any Callback<(String), Void>)?) throws { view.onChange = listener }
}

final class PatchyDateFieldView: UIView {
  var onChange: (any Callback<(String), Void>)?

  private let picker = UIDatePicker()

  /// Reads and writes wall-clock times as if in UTC, so no zone ever moves them.
  private static let wallClock: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyy-MM-dd'T'HH:mm"
    return formatter
  }()

  override init(frame: CGRect) {
    super.init(frame: frame)
    picker.preferredDatePickerStyle = .compact
    picker.datePickerMode = .time
    // Its field sits at the trailing edge of a frame wider than it, unless told otherwise.
    picker.contentHorizontalAlignment = .leading
    picker.timeZone = Self.wallClock.timeZone
    picker.addTarget(self, action: #selector(changed), for: .valueChanged)
    addSubview(picker)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  func setMode(_ mode: String) {
    picker.datePickerMode = mode == "date" ? .date : .time
    setNeedsLayout()
  }

  func setLocale(_ identifier: String) {
    picker.locale = identifier.isEmpty ? nil : Locale(identifier: identifier)
    setNeedsLayout()
  }

  func show(_ value: String) {
    guard let date = Self.wallClock.date(from: value), date != picker.date else { return }
    picker.date = date
    setNeedsLayout()
  }

  /// The field is as wide as its text, at the leading edge of the space it is given.
  override func layoutSubviews() {
    super.layoutSubviews()
    let size = picker.sizeThatFits(bounds.size)
    let width = min(size.width, bounds.width)
    let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
    picker.frame = CGRect(
      x: rtl ? bounds.width - width : 0, y: (bounds.height - size.height) / 2, width: width,
      height: size.height)
  }

  @objc private func changed() {
    onChange?.callAndForget(Self.wallClock.string(from: picker.date))
    setNeedsLayout()
  }
}
