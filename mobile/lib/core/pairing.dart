import 'dart:convert';
import 'dart:typed_data';
import 'package:crypto/crypto.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Something to tell the person, in plain words, about why pairing did not work.
class PairingProblem implements Exception {
  const PairingProblem(this.message);
  final String message;
  @override
  String toString() => message;
}

/// The computer this phone is paired with. The computer made its own certificate, so no
/// authority vouches for it: the app trusts exactly the certificate whose fingerprint came
/// with the pairing code, and nothing else.
class Pairing {
  const Pairing({required this.url, required this.fingerprint, required this.token, this.room, this.relay});

  /// The computer's own address, for when the phone is on the same network: https://192.168.1.20:7319/
  final String url;

  /// SHA-256 of its certificate, as AgentWatch shows it: AB:CD:…
  final String fingerprint;
  final String token;

  /// The computer's room on the relay, to reach it from anywhere. Null for older computers.
  final String? room;
  final String? relay;

  Uri get uri => Uri.parse(url);
  String get host => uri.host;
  int get port => uri.hasPort ? uri.port : 443;
  bool get canUseRelay => room != null && relay != null;

  Pairing withToken(String token) => Pairing(url: url, fingerprint: fingerprint, token: token, room: room, relay: relay);
}

/// What the scanned code says, before the computer has been asked anything.
class PairingCode {
  const PairingCode({required this.url, required this.code, required this.fingerprint, this.room, this.relay});

  final String url;
  final String code;
  final String fingerprint;
  final String? room;
  final String? relay;

  Pairing toPairing(String token) => Pairing(url: url, fingerprint: fingerprint, token: token, room: room, relay: relay);
}

final _room = RegExp(r'^[0-9a-f]{32}$');
final _relay = RegExp(r'^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$');
final _fingerprint = RegExp(r'^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$');

const _notACode = 'That is not an AgentWatch pairing code. On your computer, press Phone, then Pair a phone.';

/// Reads a link like https://192.168.1.20:7319/#pair=CODE&fp=AB:CD:…&room=…&relay=…
PairingCode parsePairingLink(String link) {
  final Uri uri;
  try {
    uri = Uri.parse(link.trim());
  } on FormatException {
    throw const PairingProblem(_notACode);
  }
  if (uri.scheme != 'https' || uri.host.isEmpty || uri.fragment.isEmpty) throw const PairingProblem(_notACode);

  final Map<String, String> params;
  try {
    params = Uri.splitQueryString(uri.fragment);
  } on FormatException {
    throw const PairingProblem(_notACode);
  }
  final code = params['pair'];
  if (code == null || code.isEmpty) throw const PairingProblem(_notACode);
  final fp = params['fp'];
  if (fp == null || !_fingerprint.hasMatch(fp)) {
    throw const PairingProblem('This code comes from an older AgentWatch. Update AgentWatch on your computer, then make a new code.');
  }
  final room = params['room'];
  final relay = params['relay'];
  return PairingCode(
    url: 'https://${uri.host}${uri.hasPort ? ':${uri.port}' : ''}/',
    code: code,
    fingerprint: fp.toUpperCase(),
    room: room != null && _room.hasMatch(room) ? room : null,
    relay: relay != null && _relay.hasMatch(relay) ? relay : null,
  );
}

/// A certificate's SHA-256 fingerprint in the form AgentWatch shows: AB:CD:…
String fingerprintOf(List<int> der) =>
    sha256.convert(der).bytes.map((b) => b.toRadixString(16).padLeft(2, '0').toUpperCase()).join(':');

/// Short form for showing a person: the first four bytes.
String shortFingerprint(String fingerprint) => '${fingerprint.split(':').take(4).join(':')}…';

/// Frames between the phone and the relay: [stream u32][kind u8][bytes]. See relay/src/tunnel.ts.
abstract final class Frame {
  static const open = 1;
  static const data = 2;
  static const end = 3;

  static Uint8List encode(int stream, int kind, [List<int>? bytes]) {
    final out = Uint8List(5 + (bytes?.length ?? 0));
    ByteData.view(out.buffer).setUint32(0, stream);
    out[4] = kind;
    if (bytes != null) out.setRange(5, out.length, bytes);
    return out;
  }

  /// Null for anything too short to be a frame.
  static ({int stream, int kind, Uint8List bytes})? decode(List<int> frame) {
    if (frame.length < 5) return null;
    final data = frame is Uint8List ? frame : Uint8List.fromList(frame);
    return (
      stream: ByteData.view(data.buffer, data.offsetInBytes, data.length).getUint32(0),
      kind: data[4],
      bytes: Uint8List.sublistView(data, 5),
    );
  }
}

/// Keeps the pairing on this phone.
class PairingStore {
  static const _key = 'pairing';

  Future<Pairing?> load() async {
    final prefs = await SharedPreferences.getInstance();
    final text = prefs.getString(_key);
    if (text == null) return null;
    try {
      final m = jsonDecode(text) as Map<String, dynamic>;
      return Pairing(
        url: m['url'] as String,
        fingerprint: m['fingerprint'] as String,
        token: m['token'] as String,
        room: m['room'] as String?,
        relay: m['relay'] as String?,
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> save(Pairing p) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      _key,
      jsonEncode({'url': p.url, 'fingerprint': p.fingerprint, 'token': p.token, 'room': p.room, 'relay': p.relay}),
    );
  }

  Future<void> forget() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_key);
  }
}
