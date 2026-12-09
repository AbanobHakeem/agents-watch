import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'core/app_model.dart';
import 'core/push.dart';
import 'theme.dart';
import 'ui/page_screen.dart';
import 'ui/panels.dart';
import 'ui/robot.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Push.init();
  SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.light,
    systemNavigationBarColor: Palette.ink,
    systemNavigationBarIconBrightness: Brightness.light,
  ));
  runApp(const AgentWatchApp());
}

String _deviceName() => switch (defaultTargetPlatform) {
      TargetPlatform.android => 'Android phone',
      TargetPlatform.iOS => 'iPhone',
      TargetPlatform.macOS => 'Mac',
      _ => 'Phone',
    };

class AgentWatchApp extends StatefulWidget {
  const AgentWatchApp({super.key, this.model});

  /// For tests and previews; the app makes its own otherwise.
  final AppModel? model;

  @override
  State<AgentWatchApp> createState() => _AgentWatchAppState();
}

class _AgentWatchAppState extends State<AgentWatchApp> {
  late final AppModel _model = widget.model ?? (AppModel(deviceName: _deviceName(), registerPush: Push.register)..start());

  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'AgentWatch',
        debugShowCheckedModeBanner: false,
        theme: buildTheme(),
        home: ListenableBuilder(
          listenable: _model,
          builder: (context, _) => AnimatedSwitcher(
            duration: const Duration(milliseconds: 500),
            child: _model.phase == Phase.page ? PageScreen(key: const ValueKey('page'), model: _model) : Stage(key: const ValueKey('stage'), model: _model),
          ),
        ),
      );
}

/// Everything before the computer's page: the robot, and what it has to say.
class Stage extends StatelessWidget {
  const Stage({super.key, required this.model});
  final AppModel model;

  /// How big the robot is on each screen: large to greet, small when something else needs the room.
  double _robotSize(Phase phase, bool typing) {
    if (typing) return 56;
    return switch (phase) {
      Phase.boot => 180,
      Phase.welcome => 190,
      Phase.scan => 78,
      Phase.paste => 96,
      Phase.connecting || Phase.paired => 130,
      _ => 120,
    };
  }

  Widget _panel() => switch (model.phase) {
        Phase.welcome => WelcomePanel(model: model),
        Phase.scan => ScanPanel(model: model),
        Phase.paste => PastePanel(model: model),
        Phase.connecting || Phase.paired => ConnectingPanel(model: model),
        Phase.problem => ProblemPanel(model: model),
        _ => const SizedBox.shrink(),
      };

  /// Screens that share a layout keep one key, so moving between them does not flash.
  String get _panelKey => switch (model.phase) {
        Phase.connecting || Phase.paired => 'connecting',
        final p => p.name,
      };

  @override
  Widget build(BuildContext context) {
    final typing = MediaQuery.viewInsetsOf(context).bottom > 0;
    final size = _robotSize(model.phase, typing);
    final centered = model.phase == Phase.boot;
    return Scaffold(
      resizeToAvoidBottomInset: true,
      body: Stack(children: [
        Positioned.fill(child: _Backdrop(mood: model.mood)),
        SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(26, 12, 26, 18),
            child: Column(children: [
              if (centered) const Spacer(),
              AnimatedContainer(
                duration: const Duration(milliseconds: 520),
                curve: Curves.easeOutCubic,
                height: size + 28,
                alignment: model.phase == Phase.welcome || centered ? Alignment.center : Alignment.centerLeft,
                child: Robot(mood: model.mood, size: size),
              ),
              if (centered) const Spacer() else ...[
                const SizedBox(height: 6),
                Expanded(
                  child: AnimatedSwitcher(
                    duration: const Duration(milliseconds: 360),
                    switchInCurve: Curves.easeOutCubic,
                    transitionBuilder: (child, animation) => FadeTransition(
                      opacity: animation,
                      child: SlideTransition(position: Tween(begin: const Offset(0.04, 0), end: Offset.zero).animate(animation), child: child),
                    ),
                    child: KeyedSubtree(key: ValueKey(_panelKey), child: _panel()),
                  ),
                ),
              ],
            ]),
          ),
        ),
      ]),
    );
  }
}

/// A soft glow behind the robot. Blue when things are well, gold when they are not.
class _Backdrop extends StatelessWidget {
  const _Backdrop({required this.mood});
  final Mood mood;

  @override
  Widget build(BuildContext context) {
    final glow = mood == Mood.oops ? Palette.alert : (mood == Mood.happy ? Palette.cyan : Palette.blue);
    return TweenAnimationBuilder<Color?>(
      tween: ColorTween(end: glow),
      duration: const Duration(milliseconds: 700),
      builder: (context, color, _) => DecoratedBox(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            center: const Alignment(-0.2, -0.85),
            radius: 1.1,
            colors: [(color ?? glow).withValues(alpha: mood == Mood.oops ? 0.22 : 0.30), Palette.ink],
            stops: const [0, 0.75],
          ),
        ),
      ),
    );
  }
}
