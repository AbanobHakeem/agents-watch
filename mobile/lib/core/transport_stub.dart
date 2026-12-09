import 'pairing.dart';

enum Route { direct, relay }

/// The web cannot open sockets, so it cannot reach a computer from here.
class Transport {
  Transport._();
  static final instance = Transport._();
  static const supported = false;

  Never _no() => throw const PairingProblem('Pairing needs the AgentWatch app on a phone or a Mac. The web version only shows how it looks.');

  Future<String> start(Pairing pairing) async => _no();
  Future<Route> probe(Pairing pairing) async => _no();
  Future<String> pair(PairingCode code, String name, {void Function()? onVerified}) async => _no();
  Future<bool> registerPush(Pairing pairing, String pushToken) async => false;
  Future<int?> attention(Pairing pairing) async => null;
  bool trusts(Pairing pairing, List<int> certificateDer) => false;
  Route? get route => null;
}
