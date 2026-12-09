import 'dart:async';
import 'package:flutter/foundation.dart';
import '../ui/robot.dart';
import 'pairing.dart';
import 'transport.dart';

enum Phase { boot, welcome, scan, paste, connecting, paired, problem, page }

enum PartState { waiting, active, done }

class Part {
  const Part(this.title, {this.detail, this.state = PartState.waiting});
  final String title;
  final String? detail;
  final PartState state;
  Part copy({String? detail, PartState? state}) => Part(title, detail: detail ?? this.detail, state: state ?? this.state);
}

/// What the app is doing, and what to show for it.
class AppModel extends ChangeNotifier {
  AppModel({PairingStore? store, Transport? transport, this.deviceName = 'Phone', this.registerPush})
      : _store = store ?? PairingStore(),
        _transport = transport ?? Transport.instance;

  final PairingStore _store;
  final Transport _transport;
  final String deviceName;

  /// Gives the computer this phone's push ID once the page is open.
  final Future<void> Function(Pairing)? registerPush;

  Phase phase = Phase.boot;
  String problem = '';
  String? problemTitle;
  Pairing? pairing;
  String? pageUrl;
  List<Part> steps = const [];

  /// How the robot should look for what is going on.
  Mood get mood => switch (phase) {
        Phase.scan => Mood.looking,
        Phase.connecting || Phase.boot => Mood.working,
        Phase.paired => Mood.happy,
        Phase.problem => Mood.oops,
        _ => Mood.idle,
      };

  void _go(Phase next) {
    phase = next;
    notifyListeners();
  }

  /// Opens the app: back to the computer if already paired, otherwise the welcome screen.
  Future<void> start() async {
    final saved = await _store.load();
    if (saved == null) return _go(Phase.welcome);
    pairing = saved;
    await open();
  }

  /// Shows the computer's page, through the proxy.
  Future<void> open() async {
    final p = pairing;
    if (p == null) return _go(Phase.welcome);
    if (!Transport.supported) return _go(Phase.welcome);
    _go(Phase.boot);
    try {
      pageUrl = await _transport.start(p);
      _go(Phase.page);
      final register = registerPush;
      if (register != null) unawaited(register(p));
    } catch (e) {
      fail('Can\'t reach your computer', 'Check that it is on and online, and that AgentWatch has phone access turned on.');
    }
  }

  /// Shows a screen as it would look, without pairing: for previews and tests.
  @visibleForTesting
  void preview(Phase next, {List<Part>? parts, String? title, String? message}) {
    if (parts != null) steps = parts;
    if (title != null) problemTitle = title;
    if (message != null) problem = message;
    _go(next);
  }

  /// Moves one step on: for previews and tests.
  @visibleForTesting
  void previewStep(int at, {String? detail, PartState? state}) => _step(at, detail: detail, state: state);

  void chooseScan() => _go(Phase.scan);
  void choosePaste() => _go(Phase.paste);
  void back() => _go(Phase.welcome);

  void fail(String title, String message) {
    problemTitle = title;
    problem = message;
    _go(Phase.problem);
  }

  /// Forgets the computer and starts again.
  Future<void> pairAgain() async {
    await _store.forget();
    pairing = null;
    pageUrl = null;
    _go(Phase.welcome);
  }

  void _step(int at, {String? detail, PartState? state}) {
    steps = [for (var i = 0; i < steps.length; i++) i == at ? steps[i].copy(detail: detail, state: state) : steps[i]];
    notifyListeners();
  }

  /// Gives a step time to be read before the next replaces it.
  Future<void> _read(DateTime since, [int ms = 650]) async {
    final spent = DateTime.now().difference(since).inMilliseconds;
    if (spent < ms) await Future<void>.delayed(Duration(milliseconds: ms - spent));
  }

  /// Pairs with the computer a pairing link came from.
  Future<void> pair(String link) async {
    if (phase == Phase.connecting) return;
    steps = const [
      Part('Looking for your computer', state: PartState.active),
      Part("Checking it's really yours"),
      Part('Pairing this phone'),
    ];
    _go(Phase.connecting);
    try {
      final code = parsePairingLink(link);
      var since = DateTime.now();
      final route = await _transport.probe(code.toPairing(''));
      await _read(since);
      _step(0, state: PartState.done, detail: route == Route.direct ? 'On your network' : 'Through the relay');
      _step(1, state: PartState.active);

      since = DateTime.now();
      final token = await _transport.pair(code, deviceName, onVerified: () {
        _step(1, state: PartState.done, detail: 'Certificate ${shortFingerprint(code.fingerprint)}');
        _step(2, state: PartState.active);
      });
      await _read(since);
      _step(2, state: PartState.done);

      final paired = code.toPairing(token);
      await _store.save(paired);
      pairing = paired;
      await Future<void>.delayed(const Duration(milliseconds: 350));
      _go(Phase.paired);
      await Future<void>.delayed(const Duration(milliseconds: 1500));
      await open();
    } on PairingProblem catch (e) {
      fail("Couldn't pair", e.message);
    } catch (e) {
      fail("Couldn't pair", 'Something unexpected happened: $e');
    }
  }
}
