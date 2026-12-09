// The network side. On a phone or a Mac it is transport_io.dart; on the web, which cannot open
// sockets, it is a stub that says so.
export 'transport_stub.dart' if (dart.library.io) 'transport_io.dart';
