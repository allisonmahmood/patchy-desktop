// Spawned directly by Patchy after the user chooses Restart to update. The parent stays
// alive during preparation. Its explicit commit and exit are both required to switch apps.
import CryptoKit
import Darwin
import Foundation

private enum InstallError: Error {
  case invalidRequest, notInstalled, invalidApp, invalidImage, failed(String), timedOut, changedApp
}

private func run(_ tool: String, _ arguments: [String]) throws {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: tool)
  process.arguments = arguments
  process.standardInput = FileHandle.nullDevice
  process.standardOutput = FileHandle.nullDevice
  process.standardError = FileHandle.nullDevice
  let done = DispatchSemaphore(value: 0)
  process.terminationHandler = { _ in done.signal() }
  try process.run()
  guard done.wait(timeout: .now() + 90) == .success else {
    if process.isRunning { process.terminate() }
    throw InstallError.timedOut
  }
  guard process.terminationStatus == 0 else { throw InstallError.failed(tool) }
}

private func executable(_ pid: pid_t) throws -> URL {
  var path = [CChar](repeating: 0, count: 4096)
  guard proc_pidpath(pid, &path, 4096) > 0 else { throw InstallError.notInstalled }
  return URL(fileURLWithPath: String(cString: path)).resolvingSymlinksInPath()
}

private func versionParts(_ version: String) throws -> [UInt] {
  let parts = version.components(separatedBy: ".").compactMap { UInt($0) }
  guard parts.count == 3, parts.map({ String($0) }).joined(separator: ".") == version else {
    throw InstallError.invalidApp
  }
  return parts
}

private func validate(_ app: URL) throws -> [UInt] {
  let plist = app.appendingPathComponent("Contents/Info.plist")
  let binary = app.appendingPathComponent("Contents/MacOS/Patchy")
  guard plist.resolvingSymlinksInPath().path == plist.path,
        binary.resolvingSymlinksInPath().path == binary.path,
        FileManager.default.isExecutableFile(atPath: binary.path),
        let info = try PropertyListSerialization.propertyList(
          from: Data(contentsOf: plist), options: [], format: nil
        ) as? [String: Any],
        info["CFBundleIdentifier"] as? String == "com.patchyhq.patchydesktop",
        info["CFBundleExecutable"] as? String == "Patchy",
        let version = info["CFBundleShortVersionString"] as? String
  else { throw InstallError.invalidApp }
  try run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app.path])
  return try versionParts(version)
}

private func stage(image: URL, digest: String, directory: URL, staged: URL) throws {
  let files = FileManager.default
  // Use one private snapshot for hashing and mounting. Another window can replace the cache.
  let snapshot = directory.appendingPathComponent("Patchy.dmg")
  guard try files.attributesOfItem(atPath: image.path)[.type] as? FileAttributeType == .typeRegular
  else { throw InstallError.invalidImage }
  try files.copyItem(at: image, to: snapshot)
  defer { try? files.removeItem(at: snapshot) }
  let handle = try FileHandle(forReadingFrom: snapshot)
  var hash = SHA256()
  while let bytes = try handle.read(upToCount: 1024 * 1024), !bytes.isEmpty {
    hash.update(data: bytes)
  }
  try handle.close()
  guard hash.finalize().map({ String(format: "%02x", $0) }).joined() == digest
  else { throw InstallError.invalidImage }

  let mount = directory.appendingPathComponent("image")
  try files.createDirectory(at: mount, withIntermediateDirectories: false)
  try run("/usr/bin/hdiutil", [
    "attach", snapshot.path, "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount.path,
  ])
  defer {
    do { try run("/usr/bin/hdiutil", ["detach", mount.path]) }
    catch { try? run("/usr/bin/hdiutil", ["detach", mount.path, "-force"]) }
  }
  let source = mount.appendingPathComponent("Patchy.app")
  guard source.resolvingSymlinksInPath().path == source.path else { throw InstallError.invalidApp }
  try run("/usr/bin/ditto", ["--extattr", "--qtn", source.path, staged.path])
}

private func committed(by parent: pid_t) throws -> Bool {
  let exited = DispatchSemaphore(value: 0)
  let watcher = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
  watcher.setEventHandler { exited.signal() }
  watcher.activate()
  defer { watcher.cancel() }
  guard getppid() == parent else { return false }
  try FileHandle.standardOutput.write(contentsOf: Data("READY\n".utf8))
  let deadline = Date().addingTimeInterval(60)
  for expected in "INSTALL\n".utf8 {
    var fd = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    var byte: UInt8 = 0
    let remaining = Int32(min(60, max(0, deadline.timeIntervalSinceNow)) * 1000)
    guard poll(&fd, 1, remaining) > 0, read(STDIN_FILENO, &byte, 1) == 1, byte == expected
    else { return false }
  }
  return getppid() != parent || exited.wait(timeout: .now() + 90) == .success
}

private func inode(_ app: URL) throws -> ino_t {
  var s = stat()
  guard lstat(app.path, &s) == 0, s.st_mode & mode_t(S_IFMT) == mode_t(S_IFDIR)
  else { throw InstallError.changedApp }
  return s.st_ino
}

private func install(_ launch: (URL) throws -> Void) throws {
  let args = CommandLine.arguments
  guard args.count == 5, args[1].hasPrefix("/"), ["arm64", "x64"].contains(args[4])
  else { throw InstallError.invalidRequest }
  let parent = getppid()
  let helper = try executable(getpid())
  let app = helper.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  let applications = app.deletingLastPathComponent()
  guard applications.lastPathComponent == "Applications", app.lastPathComponent == "Patchy.app",
        !app.pathComponents.contains("AppTranslocation"), !app.pathComponents.contains("Downloads"),
        FileManager.default.isWritableFile(atPath: app.path),
        helper.path == app.appendingPathComponent("Contents/Resources/patchy-mac-installer").path,
        try executable(parent).path == app.appendingPathComponent("Contents/MacOS/Patchy").path
  else { throw InstallError.notInstalled }

  let original = try inode(app)
  let requested = try versionParts(args[3])
  guard try validate(app).lexicographicallyPrecedes(requested) else { throw InstallError.invalidRequest }
  let files = FileManager.default
  let directory = applications.appendingPathComponent(".patchy-update-" + UUID().uuidString)
  try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
  var keepBackup = false
  defer { if !keepBackup { try? files.removeItem(at: directory) } }
  let staged = directory.appendingPathComponent("Patchy.app")
  try stage(image: URL(fileURLWithPath: args[1]), digest: args[2], directory: directory, staged: staged)
  let cpu = args[4] == "arm64" ? NSBundleExecutableArchitectureARM64 : NSBundleExecutableArchitectureX86_64
  let replacement = try inode(staged)
  // Foundation inspects the Mach-O itself, including on machines without Xcode tools.
  guard try validate(staged) == requested,
        Bundle(url: staged)?.executableArchitectures?.contains(NSNumber(value: cpu)) == true
  else { throw InstallError.invalidApp }
  guard try committed(by: parent) else { return }

  // A second updater or a manual install may have won the race. Never replace that copy.
  guard try inode(app) == original, try inode(staged) == replacement
  else { throw InstallError.changedApp }
  guard renamex_np(app.path, staged.path, UInt32(RENAME_SWAP)) == 0 else {
    if try inode(app) == original { try? launch(app) }
    throw InstallError.failed("replace")
  }
  do {
    try launch(app)
  } catch {
    // Preserve the last working copy even if rollback itself is refused.
    keepBackup = true
    if try inode(app) == replacement, try inode(staged) == original,
       renamex_np(app.path, staged.path, UInt32(RENAME_SWAP)) == 0 {
      keepBackup = false
      try? launch(app)
    }
    throw error
  }
}

#if !PATCHY_INSTALLER_TEST
signal(SIGPIPE, SIG_IGN)
do {
  try install { try run("/usr/bin/open", ["-n", $0.path]) }
} catch {
  FileHandle.standardError.write(Data("Patchy update failed.\n".utf8))
  exit(1)
}
#endif
