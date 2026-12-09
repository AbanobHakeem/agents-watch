import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'pairing.dart';

enum Route { direct, relay }

/// How the phone reaches its computer.
///
/// A small proxy listens on this phone at https://127.0.0.1:7319. The page, the pairing and every
/// request go through it, so the page's address never changes. For each connection it goes straight
/// to the computer when the phone is on the same network, and through the relay otherwise. It only
/// passes bytes along: the TLS connection runs from here to the computer, pinned to the paired
/// certificate, so the relay sees nothing it can read.
class Transport {
  Transport._();
  static final instance = Transport._();
  static const supported = true;

  static const _port = 7319;
  static const _sameNetworkFor = Duration(seconds: 15);

  ServerSocket? _server;
  Pairing? _target;
  _RelayTunnel? _tunnel;
  Route? route;
  bool _near = false;
  DateTime _checkedAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// Starts the proxy if need be, and says where to find the computer through it.
  Future<String> start(Pairing pairing) async {
    final t = _target;
    if (t == null || t.url != pairing.url || t.room != pairing.room || t.relay != pairing.relay || t.fingerprint != pairing.fingerprint) {
      _tunnel?.close();
      _tunnel = pairing.canUseRelay ? _RelayTunnel(pairing.relay!, pairing.room!) : null;
      _target = pairing;
      _near = false;
      _checkedAt = DateTime.fromMillisecondsSinceEpoch(0);
    }
    var server = _server;
    if (server == null) {
      // The same port each time keeps the page's saved settings; another if something holds it.
      try {
        server = await ServerSocket.bind(InternetAddress.loopbackIPv4, _port);
      } on SocketException {
        server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      }
      server.listen((client) => unawaited(_serve(client).catchError((_) => client.destroy())));
      _server = server;
    }
    return 'https://127.0.0.1:${server.port}/';
  }

  /// Whether to trust a certificate: only the one this phone paired with.
  bool trusts(Pairing pairing, List<int> certificateDer) =>
      fingerprintOf(certificateDer).toLowerCase() == pairing.fingerprint.toLowerCase();

  /// Finds the way to the computer: straight, or through the relay.
  Future<Route> probe(Pairing pairing) async {
    await start(pairing);
    if (await _onSameNetwork(pairing, fresh: true)) return route = Route.direct;
    if (_tunnel != null && await _tunnel!.reachable()) return route = Route.relay;
    throw PairingProblem(
      pairing.canUseRelay
          ? 'Could not reach your computer. Check that it is on and online, and that AgentWatch is running with phone access turned on.'
          : 'Could not reach your computer. Check that this phone is on the same network, and that AgentWatch has phone access turned on.',
    );
  }

  /// Swaps the code from the QR for this phone's own token. `onVerified` is called once the
  /// computer has shown the certificate the code promised.
  Future<String> pair(PairingCode code, String name, {void Function()? onVerified}) async {
    final pairing = code.toPairing('');
    final base = await start(pairing);
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 12)
      ..badCertificateCallback = (cert, host, port) => trusts(pairing, cert.der);
    try {
      final request = await client.postUrl(Uri.parse('${base}api/pair'));
      onVerified?.call();
      request.headers.contentType = ContentType.json;
      request.add(utf8.encode(jsonEncode({'code': code.code, 'name': name})));
      final response = await request.close().timeout(const Duration(seconds: 15));
      final body = await utf8.decodeStream(response);
      switch (response.statusCode) {
        case 201:
          return (jsonDecode(body) as Map<String, dynamic>)['token'] as String;
        case 401:
          throw const PairingProblem('That code is wrong, used or too old. Make a new one on your computer.');
        default:
          throw PairingProblem('Your computer refused to pair (${response.statusCode}). Make a new code and try again.');
      }
    } on PairingProblem {
      rethrow;
    } on HandshakeException {
      throw const PairingProblem("Your computer's certificate does not match the code. Make a new code on your computer and scan it again.");
    } on TimeoutException {
      throw const PairingProblem('Your computer did not answer in time. Check that it is on and online, then try again.');
    } on SocketException {
      throw const PairingProblem('Could not reach your computer. Check that it is on and online, and that phone access is turned on.');
    } finally {
      client.close(force: true);
    }
  }

  /// Gives the computer this phone's push ID. True when the computer will push to this phone.
  Future<bool> registerPush(Pairing pairing, String pushToken) async {
    final base = await start(pairing);
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 12)
      ..badCertificateCallback = (cert, host, port) => trusts(pairing, cert.der);
    try {
      final request = await client.postUrl(Uri.parse('${base}api/push'));
      request.headers.contentType = ContentType.json;
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${pairing.token}');
      request.add(utf8.encode(jsonEncode({'token': pushToken})));
      final response = await request.close().timeout(const Duration(seconds: 15));
      final body = await utf8.decodeStream(response);
      return response.statusCode == 200 && (jsonDecode(body) as Map<String, dynamic>)['push'] == true;
    } catch (_) {
      return false;
    } finally {
      client.close(force: true);
    }
  }

  /// How many agents need you, asked of the computer. Null when it can't be reached right now.
  Future<int?> attention(Pairing pairing) async {
    final base = await start(pairing);
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 6)
      ..badCertificateCallback = (cert, host, port) => trusts(pairing, cert.der);
    try {
      final request = await client.getUrl(Uri.parse('${base}api/attention'));
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${pairing.token}');
      final response = await request.close().timeout(const Duration(seconds: 8));
      final body = await utf8.decodeStream(response);
      if (response.statusCode != 200) return null;
      return ((jsonDecode(body) as Map<String, dynamic>)['needsYou'] as num?)?.toInt();
    } catch (_) {
      return null;
    } finally {
      client.close(force: true);
    }
  }

  // ---- the proxy

  Future<void> _serve(Socket client) async {
    final pairing = _target;
    if (pairing == null) return client.destroy();
    if (await _onSameNetwork(pairing)) {
      final direct = await _connectDirect(pairing);
      if (direct != null) {
        route = Route.direct;
        return _pipe(client, direct);
      }
    }
    final tunnel = _tunnel;
    if (tunnel == null) return client.destroy();
    route = Route.relay;
    await tunnel.carry(client);
  }

  Future<Socket?> _connectDirect(Pairing p) async {
    try {
      return await Socket.connect(p.host, p.port, timeout: const Duration(milliseconds: 1500));
    } catch (_) {
      _near = false;
      _checkedAt = DateTime.now();
      return null;
    }
  }

  /// Whether the computer answers directly with the paired certificate. The certificate matters,
  /// not just the address: another network may have a different device at the same address.
  Future<bool> _onSameNetwork(Pairing p, {bool fresh = false}) async {
    if (!fresh && DateTime.now().difference(_checkedAt) < _sameNetworkFor) return _near;
    var found = false;
    try {
      final socket = await SecureSocket.connect(
        p.host,
        p.port,
        timeout: const Duration(milliseconds: 1500),
        onBadCertificate: (cert) => trusts(p, cert.der),
      );
      socket.destroy();
      found = true;
    } catch (_) {
      found = false;
    }
    _near = found;
    _checkedAt = DateTime.now();
    return found;
  }

  void _pipe(Socket a, Socket b) {
    void close() {
      a.destroy();
      b.destroy();
    }

    void forward(Socket from, Socket to) => from.listen(
          (data) {
            try {
              to.add(data);
            } catch (_) {
              close();
            }
          },
          onDone: close,
          onError: (_) => close(),
          cancelOnError: true,
        );
    forward(a, b);
    forward(b, a);
  }
}

/// The phone's end of the tunnel through the relay: one WebSocket carrying every stream.
class _RelayTunnel {
  _RelayTunnel(this.relay, this.room);

  final String relay;
  final String room;
  WebSocket? _ws;
  Future<WebSocket?>? _opening;
  final _streams = <int, Socket>{};
  var _next = 1;
  Timer? _idle;

  /// Whether the relay can be reached, and has the computer in its room.
  Future<bool> reachable() async => await _socket() != null;

  Future<WebSocket?> _socket() {
    final ws = _ws;
    if (ws != null && ws.readyState == WebSocket.open) return Future.value(ws);
    return _opening ??= _open().whenComplete(() => _opening = null);
  }

  Future<WebSocket?> _open() async {
    try {
      final ws = await WebSocket.connect('wss://$relay/tunnel/$room?role=phone').timeout(const Duration(seconds: 10));
      ws.pingInterval = const Duration(seconds: 25);
      ws.listen(
        (message) {
          if (message is List<int>) _receive(message);
        },
        onDone: () => _lost(ws),
        onError: (_) => _lost(ws),
        cancelOnError: true,
      );
      _ws = ws;
      return ws;
    } catch (_) {
      return null;
    }
  }

  /// Carries one local connection through the relay until either end closes it.
  Future<void> carry(Socket local) async {
    final ws = await _socket();
    if (ws == null) return local.destroy();
    final id = _next++;
    _streams[id] = local;
    _idle?.cancel();
    _send(ws, Frame.encode(id, Frame.open));

    void finish() {
      if (_streams.remove(id) != null) _send(ws, Frame.encode(id, Frame.end));
      local.destroy();
      _idleSoon();
    }

    local.listen(
      (data) {
        for (var at = 0; at < data.length; at += 32 * 1024) {
          final end = at + 32 * 1024 < data.length ? at + 32 * 1024 : data.length;
          _send(ws, Frame.encode(id, Frame.data, Uint8List.sublistView(Uint8List.fromList(data), at, end)));
        }
      },
      onDone: finish,
      onError: (_) => finish(),
      cancelOnError: true,
    );
  }

  void _send(WebSocket ws, Uint8List frame) {
    try {
      ws.add(frame);
    } catch (_) {
      // Closed: the close handler tidies up.
    }
  }

  void _receive(List<int> message) {
    final frame = Frame.decode(message);
    if (frame == null) return;
    final local = _streams[frame.stream];
    if (local == null) return;
    try {
      if (frame.kind == Frame.data) {
        local.add(frame.bytes);
      } else if (frame.kind == Frame.end) {
        _streams.remove(frame.stream);
        local.close();
      }
    } catch (_) {
      _streams.remove(frame.stream);
      local.destroy();
    }
  }

  void _lost(WebSocket ws) {
    if (_ws == ws) _ws = null;
    for (final s in _streams.values) {
      s.destroy();
    }
    _streams.clear();
  }

  /// With nothing open for a minute, let the WebSocket go, so it does not keep the radio awake.
  void _idleSoon() {
    if (_streams.isNotEmpty) return;
    _idle?.cancel();
    _idle = Timer(const Duration(seconds: 60), () {
      if (_streams.isEmpty) {
        _ws?.close();
        _ws = null;
      }
    });
  }

  void close() {
    _idle?.cancel();
    _ws?.close();
    _ws = null;
    for (final s in _streams.values) {
      s.destroy();
    }
    _streams.clear();
  }
}
