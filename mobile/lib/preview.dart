// ignore_for_file: invalid_use_of_visible_for_testing_member
// Not part of the app: shows each screen in a browser, for looking at the design.
// flutter build web -t lib/preview.dart   then open it with #welcome, #connecting, #problem …
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:web/web.dart' as web;
import 'core/app_model.dart';
import 'main.dart';

class _Preview extends AppModel {
  _Preview() : super(deviceName: 'Preview');

  @override
  Future<void> start() async {}

  /// A made-up pairing, at the pace of a real one, so the steps can be seen to tick.
  @override
  Future<void> pair(String link) async {
    const parts = [Part('Looking for your computer', state: PartState.active), Part("Checking it's really yours"), Part('Pairing this phone')];
    preview(Phase.connecting, parts: parts);
    await Future<void>.delayed(const Duration(milliseconds: 1400));
    previewStep(0, state: PartState.done, detail: 'On your network');
    previewStep(1, state: PartState.active);
    await Future<void>.delayed(const Duration(milliseconds: 1300));
    previewStep(1, state: PartState.done, detail: 'Certificate 4F:58:CC:70…');
    previewStep(2, state: PartState.active);
    await Future<void>.delayed(const Duration(milliseconds: 1300));
    previewStep(2, state: PartState.done);
    await Future<void>.delayed(const Duration(milliseconds: 400));
    preview(Phase.paired);
  }
}

void main() {
  final model = _Preview();
  final at = web.window.location.hash.replaceAll('#', '');
  const parts = [
    Part('Looking for your computer', detail: 'Through the relay', state: PartState.done),
    Part("Checking it's really yours", detail: 'Certificate 4F:58:CC:70…', state: PartState.active),
    Part('Pairing this phone'),
  ];
  switch (at) {
    case 'scan':
      model.preview(Phase.scan);
    case 'paste':
      model.preview(Phase.paste);
    case 'connecting':
      model.preview(Phase.connecting, parts: parts);
    case 'paired':
      model.preview(Phase.paired, parts: [for (final p in parts) p.copy(state: PartState.done)]);
    case 'problem':
      model.preview(Phase.problem, title: "Couldn't pair", message: 'That code is wrong, used or too old. Make a new one on your computer.');
    case 'boot':
      model.preview(Phase.boot);
    default:
      model.preview(Phase.welcome);
  }
  // Framed at a phone's size, so the proportions can be judged on a wide screen.
  runApp(Directionality(
    textDirection: TextDirection.ltr,
    child: ColoredBox(
      color: const Color(0xFF05060F),
      child: Center(
        child: ClipRRect(
          borderRadius: BorderRadius.circular(36),
          child: SizedBox(
            width: 390,
            height: 720,
            child: MediaQuery(
              data: const MediaQueryData(size: Size(390, 720), devicePixelRatio: 2, padding: EdgeInsets.only(top: 28, bottom: 14)),
              child: AgentWatchApp(model: model),
            ),
          ),
        ),
      ),
    ),
  ));
}
