import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../theme.dart';

/// What the robot is doing. It is the app's status light: it says how things are going.
enum Mood {
  /// Waiting. Breathes, blinks now and then.
  idle,

  /// Looking for the code: its eyes sweep from side to side.
  looking,

  /// Busy talking to the computer: its eyes and antenna glow.
  working,

  /// Done. It hops and its eyes turn into smiles.
  happy,

  /// Something went wrong. It shakes its head; its eyes turn gold.
  oops,
}

/// The robot from the AgentWatch icon, drawn in code so it can move.
class Robot extends StatefulWidget {
  const Robot({super.key, this.mood = Mood.idle, this.size = 200});

  final Mood mood;
  final double size;

  @override
  State<Robot> createState() => _RobotState();
}

class _RobotState extends State<Robot> with TickerProviderStateMixin {
  /// Runs forever: breathing, antenna, blinking, looking.
  late final AnimationController _loop = AnimationController(vsync: this, duration: const Duration(seconds: 8))..repeat();

  /// A one-off: the hop, or the shake, when the mood changes to happy or oops.
  late final AnimationController _once = AnimationController(vsync: this, duration: const Duration(milliseconds: 900));

  /// The size, eased, so the robot grows and shrinks between screens.
  late double _from = widget.size;

  @override
  void didUpdateWidget(Robot old) {
    super.didUpdateWidget(old);
    if (old.mood != widget.mood && (widget.mood == Mood.happy || widget.mood == Mood.oops)) {
      _once.forward(from: 0);
    }
    if (old.size != widget.size) _from = old.size;
  }

  @override
  void initState() {
    super.initState();
    if (widget.mood == Mood.happy || widget.mood == Mood.oops) _once.forward();
  }

  @override
  void dispose() {
    _loop.dispose();
    _once.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // People who ask for less motion get a robot that holds still.
    final still = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    return TweenAnimationBuilder<double>(
      key: ValueKey(widget.size),
      tween: Tween(begin: _from, end: widget.size),
      duration: const Duration(milliseconds: 520),
      curve: Curves.easeOutCubic,
      builder: (context, size, _) => RepaintBoundary(
        child: AnimatedBuilder(
          animation: Listenable.merge([_loop, _once]),
          builder: (context, _) => CustomPaint(
            size: Size(size, size),
            painter: _RobotPainter(mood: widget.mood, t: still ? 0.0 : _loop.value, once: still ? 1.0 : _once.value, still: still),
          ),
        ),
      ),
    );
  }
}

class _RobotPainter extends CustomPainter {
  _RobotPainter({required this.mood, required this.t, required this.once, required this.still});

  final Mood mood;
  final double t;
  final double once;
  final bool still;

  static const _tau = math.pi * 2;

  /// How open the eyes are: 1, except for a quick blink every few seconds.
  double get _blink {
    if (still) return 1;
    final at = (t * 8) % 3.4; // seconds into a 3.4 s cycle, as the loop lasts 8 s
    return at > 3.2 ? 1 - math.sin((at - 3.2) / 0.2 * math.pi) * 0.92 : 1;
  }

  /// Where the eyes look, from -1 (left) to 1 (right).
  double get _look => switch (mood) {
        Mood.looking => math.sin(t * _tau * 2.0),
        Mood.idle => still ? 0 : math.sin(t * _tau) * 0.35,
        _ => 0,
      };

  @override
  void paint(Canvas canvas, Size size) {
    final k = size.width / 128;
    canvas.save();
    canvas.scale(k);

    // Breathing, hopping, shaking.
    final breathe = still ? 0.0 : math.sin(t * _tau * 2) * 1.2;
    final hop = mood == Mood.happy ? -math.sin(once * math.pi * 2).abs() * 12 * (1 - once) : 0.0;
    final shake = mood == Mood.oops ? math.sin(once * math.pi * 6) * (1 - once) * 5 : 0.0;
    canvas.translate(64, 64);
    canvas.rotate(shake * 0.012);
    canvas.translate(-64 + shake, -64 + breathe + hop);

    final working = mood == Mood.working;
    final pulse = working ? (0.5 + 0.5 * math.sin(t * _tau * 4)) : 0.0;
    final eye = mood == Mood.oops ? Palette.gold : Palette.cyan;

    // A soft glow behind the head while it works.
    if (working) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(const Rect.fromLTWH(22, 30, 84, 70), const Radius.circular(24)),
        Paint()
          ..color = Palette.cyan.withValues(alpha: 0.10 + 0.14 * pulse)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 14),
      );
    }

    final white = Paint()..color = Palette.shell;
    // Antenna: it sways like a spring, and the ball lights up while it works.
    final sway = still ? 0.0 : math.sin(t * _tau * 2 + 1) * 3.2 + (mood == Mood.looking ? math.sin(t * _tau * 4) * 1.5 : 0);
    final ball = Offset(64 + sway, 14);
    canvas.drawPath(
      Path()
        ..moveTo(62, 31)
        ..quadraticBezierTo(62 + sway * 0.2, 22, ball.dx - 1.2, ball.dy + 2)
        ..lineTo(ball.dx + 1.2, ball.dy + 2)
        ..quadraticBezierTo(66 + sway * 0.2, 22, 66, 31)
        ..close(),
      white,
    );
    final ballColor = mood == Mood.oops ? Palette.mist : Palette.gold;
    if (working || mood == Mood.happy) {
      canvas.drawCircle(
        ball,
        10 + 3 * pulse,
        Paint()
          ..color = ballColor.withValues(alpha: 0.35 + 0.3 * pulse)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 6),
      );
    }
    canvas.drawCircle(ball, 7, Paint()..color = ballColor);

    // Ears, head, visor.
    for (final x in [14.0, 104.0]) {
      canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(x, 54, 10, 22), const Radius.circular(5)), white);
    }
    canvas.drawRRect(RRect.fromRectAndRadius(const Rect.fromLTWH(22, 30, 84, 70), const Radius.circular(24)), white);
    canvas.drawRRect(RRect.fromRectAndRadius(const Rect.fromLTWH(32, 44, 64, 40), const Radius.circular(16)), Paint()..color = Palette.screen);

    // Eyes.
    final look = _look * 3.5;
    final glow = Paint()
      ..color = eye.withValues(alpha: 0.35 + 0.35 * pulse)
      ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 5);
    for (final cx in [50.0, 78.0]) {
      final center = Offset(cx + look, 63);
      if (mood == Mood.happy) {
        // Smiling eyes: ^ ^
        final arc = Rect.fromCenter(center: center.translate(0, 4), width: 13, height: 13);
        canvas.drawArc(arc, math.pi, math.pi, false, Paint()
          ..color = eye
          ..style = PaintingStyle.stroke
          ..strokeWidth = 4.2
          ..strokeCap = StrokeCap.round);
        continue;
      }
      final open = mood == Mood.oops ? 0.62 : _blink;
      final h = 16 * open;
      final rect = RRect.fromRectAndRadius(Rect.fromCenter(center: center, width: 10, height: h), const Radius.circular(5));
      if (working || mood == Mood.oops) canvas.drawRRect(rect.inflate(2), glow);
      canvas.drawRRect(rect, Paint()..color = eye);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_RobotPainter old) => old.t != t || old.once != once || old.mood != mood || old.still != still;
}
