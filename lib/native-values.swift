import Foundation

@_cdecl("gnCLIInitializeOpenEvent")
public func initializeOpenEvent(
    _ documentStorage: UnsafeMutableRawPointer,
    _ pageStorage: UnsafeMutableRawPointer,
    _ rawDocument: UnsafePointer<CChar>,
    _ rawPage: UnsafePointer<CChar>
) -> Int32 {
    let document = String(cString: rawDocument)
    let page = String(cString: rawPage)
    guard UUID(uuidString: document) != nil, UUID(uuidString: page) != nil else { return 0 }
    documentStorage.assumingMemoryBound(to: String.self).initialize(to: document)
    pageStorage.assumingMemoryBound(to: String.self).initialize(to: page)
    return 1
}

@_cdecl("gnCLIValidateIdentityLiteral")
public func validateIdentityLiteral(_ first: UInt64, _ pointer: UInt64, _ expected: UnsafePointer<CChar>) -> Int32 {
    let value = unsafeBitCast((first, pointer), to: String.self)
    return value == String(cString: expected) ? 1 : 0
}

@_cdecl("gnCLISetImportFolder")
public func setImportFolder(_ storage: UnsafeMutableRawPointer, _ rawID: UnsafePointer<CChar>) -> Int32 {
    let folder = String(cString: rawID)
    let field = storage.assumingMemoryBound(to: String.self)
    guard UUID(uuidString: folder) != nil, field.pointee.isEmpty || UUID(uuidString: field.pointee) != nil else { return 0 }
    field.pointee = folder
    return 1
}
