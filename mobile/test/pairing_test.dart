import 'dart:typed_data';
import 'package:agentwatch_phone/core/pairing.dart';
import 'package:flutter_test/flutter_test.dart';

// A link as the computer makes it (see src/server.ts): the fingerprint's colons are escaped.
const _fp = '4F:58:CC:70:29:43:E4:DB:7A:66:E1:07:88:7E:B7:00:C8:81:D0:38:FB:4F:59:62:CD:6B:4B:2D:DE:6C:98:85';
final _link = 'https://192.168.1.15:7319/#pair=9452398e40326acc6cdfb0eea82d513c&fp=${Uri.encodeComponent(_fp)}'
    '&room=c2cdc0d2763a31bf6606e2a7ef4bf72b&relay=agentwatch-push.example.workers.dev';

void main() {
  group('pairing link', () {
    test('is read the way the computer wrote it, which the Kotlin app could not do', () {
      final code = parsePairingLink(_link);
      expect(code.url, 'https://192.168.1.15:7319/');
      expect(code.code, '9452398e40326acc6cdfb0eea82d513c');
      expect(code.fingerprint, _fp);
      expect(code.room, 'c2cdc0d2763a31bf6606e2a7ef4bf72b');
      expect(code.relay, 'agentwatch-push.example.workers.dev');
    });

    test('works for a computer that has no relay', () {
      final code = parsePairingLink('https://10.0.0.5:7319/#pair=abc&fp=${Uri.encodeComponent(_fp)}');
      expect(code.room, isNull);
      expect(code.relay, isNull);
      expect(code.toPairing('t').canUseRelay, isFalse);
    });

    test('ignores a room or relay that is not shaped like one, rather than trusting it', () {
      final code = parsePairingLink('https://10.0.0.5:7319/#pair=abc&fp=${Uri.encodeComponent(_fp)}&room=short&relay=evil.com/path');
      expect(code.room, isNull);
      expect(code.relay, isNull);
    });

    test('says what to do for anything that is not a pairing code', () {
      for (final bad in ['', 'hello', 'http://10.0.0.5:7319/#pair=abc', 'https://10.0.0.5:7319/', 'https://10.0.0.5:7319/#nope=1', 'https://#pair=x', '%%%']) {
        expect(() => parsePairingLink(bad), throwsA(isA<PairingProblem>().having((e) => e.message, 'message', contains('pairing code'))), reason: bad);
      }
    });

    test('tells an old computer apart from a wrong code', () {
      expect(() => parsePairingLink('https://10.0.0.5:7319/#pair=abc'), throwsA(isA<PairingProblem>().having((e) => e.message, 'message', contains('older AgentWatch'))));
    });

    test('ignores spaces around a pasted link', () {
      expect(parsePairingLink('  $_link\n').code, '9452398e40326acc6cdfb0eea82d513c');
    });
  });

  group('fingerprint', () {
    test('is the SHA-256 of the certificate, in the form AgentWatch shows', () {
      // SHA-256 of the three bytes 61 62 63 ("abc").
      expect(fingerprintOf([0x61, 0x62, 0x63]),
          'BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD');
    });

    test('is shortened for people', () {
      expect(shortFingerprint(_fp), '4F:58:CC:70…');
    });
  });

  group('relay frames', () {
    test('carry the stream, the kind and the bytes, as relay/src/tunnel.ts expects', () {
      final out = Frame.encode(7, Frame.data, [1, 2, 3]);
      expect(out, Uint8List.fromList([0, 0, 0, 7, 2, 1, 2, 3]));
      final back = Frame.decode(out)!;
      expect(back.stream, 7);
      expect(back.kind, Frame.data);
      expect(back.bytes, [1, 2, 3]);
    });

    test('an open has no bytes, and a runt is dropped', () {
      expect(Frame.encode(0x01020304, Frame.open), Uint8List.fromList([1, 2, 3, 4, 1]));
      expect(Frame.decode([1, 2, 3]), isNull);
    });

    test('are read correctly from a view into a bigger buffer', () {
      final big = Uint8List.fromList([9, 9, 0, 0, 0, 5, 3, 9, 9]);
      final frame = Frame.decode(Uint8List.sublistView(big, 2, 7))!;
      expect((frame.stream, frame.kind, frame.bytes.length), (5, Frame.end, 0));
    });
  });
}
