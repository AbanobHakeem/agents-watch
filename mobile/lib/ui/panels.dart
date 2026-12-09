import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import '../core/app_model.dart';
import '../theme.dart';

class PrimaryButton extends StatelessWidget {
  const PrimaryButton(this.label, this.onTap, {super.key, this.icon});
  final String label;
  final VoidCallback? onTap;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        height: 58,
        child: FilledButton(
          onPressed: onTap,
          style: FilledButton.styleFrom(
            backgroundColor: Palette.blue,
            foregroundColor: Palette.shell,
            disabledBackgroundColor: Palette.lift,
            disabledForegroundColor: Palette.mist,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
          ),
          child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
            if (icon != null) ...[Icon(icon, size: 22), const SizedBox(width: 10)],
            Text(label, style: Type.button),
          ]),
        ),
      );
}

class QuietButton extends StatelessWidget {
  const QuietButton(this.label, this.onTap, {super.key});
  final String label;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        height: 52,
        child: TextButton(
          onPressed: onTap,
          style: TextButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16))),
          child: Text(label, style: Type.bodyStrong.copyWith(color: Palette.cyan)),
        ),
      );
}

/// First thing seen: what this is, and the one thing to do.
class WelcomePanel extends StatelessWidget {
  const WelcomePanel({super.key, required this.model});
  final AppModel model;

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Your agents,\non your phone', style: Type.display),
          const SizedBox(height: 14),
          Text('See what each one is doing, answer when it asks, and stop it if it goes wrong.', style: Type.body),
          const Spacer(),
          Text('On your computer, open AgentWatch, press Phone, then Pair a phone.', style: Type.small),
          const SizedBox(height: 16),
          PrimaryButton('Scan the code', model.chooseScan, icon: Icons.qr_code_scanner_rounded),
          const SizedBox(height: 4),
          QuietButton('Paste a link instead', model.choosePaste),
        ],
      );
}

/// The camera, in a frame with a line that sweeps across it while it looks.
class ScanPanel extends StatefulWidget {
  const ScanPanel({super.key, required this.model});
  final AppModel model;

  @override
  State<ScanPanel> createState() => _ScanPanelState();
}

class _ScanPanelState extends State<ScanPanel> with SingleTickerProviderStateMixin {
  late final AnimationController _sweep = AnimationController(vsync: this, duration: const Duration(milliseconds: 2200))..repeat(reverse: true);
  final _camera = MobileScannerController(formats: const [BarcodeFormat.qrCode], detectionSpeed: DetectionSpeed.noDuplicates);
  var _taken = false;

  @override
  void dispose() {
    _sweep.dispose();
    _camera.dispose();
    super.dispose();
  }

  void _detected(BarcodeCapture capture) {
    if (_taken) return;
    for (final code in capture.barcodes) {
      final text = code.rawValue;
      if (text != null && text.isNotEmpty) {
        _taken = true;
        widget.model.pair(text);
        return;
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final still = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('Point at the code', style: Type.title),
        const SizedBox(height: 6),
        Text('It is on your computer, in the Phone window.', style: Type.body),
        const SizedBox(height: 20),
        Expanded(
          child: Center(
            child: AspectRatio(
              aspectRatio: 1,
              child: ClipRRect(
                borderRadius: BorderRadius.circular(28),
                child: Stack(fit: StackFit.expand, children: [
                  ColoredBox(
                    color: Palette.screen,
                    child: MobileScanner(
                      controller: _camera,
                      onDetect: _detected,
                      errorBuilder: (context, error) => Padding(
                        padding: const EdgeInsets.all(28),
                        child: Center(
                          child: Text(
                            error.errorCode == MobileScannerErrorCode.permissionDenied
                                ? 'Camera access is off. Allow it in Settings, or paste the link instead.'
                                : "The camera isn't available. Paste the link instead.",
                            textAlign: TextAlign.center,
                            style: Type.body,
                          ),
                        ),
                      ),
                    ),
                  ),
                  IgnorePointer(
                    child: AnimatedBuilder(
                      animation: _sweep,
                      builder: (context, _) => CustomPaint(painter: _FramePainter(still ? 0.5 : Curves.easeInOut.transform(_sweep.value))),
                    ),
                  ),
                ]),
              ),
            ),
          ),
        ),
        const SizedBox(height: 12),
        QuietButton('Paste a link instead', widget.model.choosePaste),
        QuietButton('Back', widget.model.back),
      ],
    );
  }
}

class _FramePainter extends CustomPainter {
  _FramePainter(this.sweep);
  final double sweep;

  @override
  void paint(Canvas canvas, Size size) {
    final corner = Paint()
      ..color = Palette.cyan
      ..style = PaintingStyle.stroke
      ..strokeWidth = 5
      ..strokeCap = StrokeCap.round;
    const m = 22.0, l = 38.0;
    final w = size.width, h = size.height;
    for (final (x, y, dx, dy) in [(m, m, 1.0, 1.0), (w - m, m, -1.0, 1.0), (m, h - m, 1.0, -1.0), (w - m, h - m, -1.0, -1.0)]) {
      canvas.drawPath(
        Path()
          ..moveTo(x, y + dy * l)
          ..lineTo(x, y)
          ..lineTo(x + dx * l, y),
        corner,
      );
    }
    final y = m + (h - 2 * m) * sweep;
    canvas.drawRect(
      Rect.fromLTRB(m, y - 14, w - m, y + 1),
      Paint()..shader = LinearGradient(begin: Alignment.topCenter, end: Alignment.bottomCenter, colors: [Palette.cyan.withValues(alpha: 0), Palette.cyan.withValues(alpha: 0.35)]).createShader(Rect.fromLTRB(m, y - 14, w - m, y + 1)),
    );
    canvas.drawLine(Offset(m, y), Offset(w - m, y), Paint()..color = Palette.cyan..strokeWidth = 2);
  }

  @override
  bool shouldRepaint(_FramePainter old) => old.sweep != sweep;
}

/// For when the camera is not an option: the link shown under the code.
class PastePanel extends StatefulWidget {
  const PastePanel({super.key, required this.model});
  final AppModel model;

  @override
  State<PastePanel> createState() => _PastePanelState();
}

class _PastePanelState extends State<PastePanel> {
  final _link = TextEditingController();

  @override
  void dispose() {
    _link.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Paste the link', style: Type.title),
          const SizedBox(height: 6),
          Text('It is shown under the code, in the Phone window on your computer.', style: Type.body),
          const SizedBox(height: 20),
          TextField(
            controller: _link,
            autofocus: true,
            minLines: 3,
            maxLines: 5,
            keyboardType: TextInputType.url,
            autocorrect: false,
            enableSuggestions: false,
            style: Type.mono.copyWith(color: Palette.shell),
            decoration: InputDecoration(
              hintText: 'https://…#pair=…',
              hintStyle: Type.mono,
              filled: true,
              fillColor: Palette.screen,
              border: OutlineInputBorder(borderRadius: BorderRadius.circular(18), borderSide: BorderSide.none),
              contentPadding: const EdgeInsets.all(18),
            ),
            onChanged: (_) => setState(() {}),
          ),
          const Spacer(),
          PrimaryButton('Connect', _link.text.trim().isEmpty ? null : () => widget.model.pair(_link.text)),
          const SizedBox(height: 4),
          QuietButton('Back', widget.model.back),
        ],
      );
}

/// What is happening while pairing: three steps that tick off as they happen.
class ConnectingPanel extends StatelessWidget {
  const ConnectingPanel({super.key, required this.model});
  final AppModel model;

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(model.phase == Phase.paired ? 'Paired' : 'Connecting', style: Type.title),
          const SizedBox(height: 26),
          for (final step in model.steps) _PartRow(step: step),
        ],
      );
}

class _PartRow extends StatelessWidget {
  const _PartRow({required this.step});
  final Part step;

  @override
  Widget build(BuildContext context) {
    final active = step.state == PartState.active;
    final done = step.state == PartState.done;
    return Padding(
      padding: const EdgeInsets.only(bottom: 22),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(width: 34, height: 34, child: _Tick(state: step.state)),
        const SizedBox(width: 16),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            AnimatedDefaultTextStyle(
              duration: const Duration(milliseconds: 300),
              style: Type.bodyStrong.copyWith(color: done || active ? Palette.shell : Palette.mist.withValues(alpha: 0.6)),
              child: Text(step.title),
            ),
            AnimatedSize(
              duration: const Duration(milliseconds: 300),
              curve: Curves.easeOutCubic,
              alignment: Alignment.topLeft,
              child: step.detail == null ? const SizedBox(width: double.infinity) : Padding(padding: const EdgeInsets.only(top: 2), child: Text(step.detail!, style: Type.small)),
            ),
          ]),
        ),
      ]),
    );
  }
}

/// An empty ring, then a spinning one while it happens, then a tick that pops in.
class _Tick extends StatelessWidget {
  const _Tick({required this.state});
  final PartState state;

  @override
  Widget build(BuildContext context) {
    switch (state) {
      case PartState.waiting:
        return Container(decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: Palette.lift, width: 2.5)));
      case PartState.active:
        return const Padding(
          padding: EdgeInsets.all(4),
          child: CircularProgressIndicator(strokeWidth: 3, color: Palette.cyan, strokeCap: StrokeCap.round),
        );
      case PartState.done:
        return TweenAnimationBuilder<double>(
          tween: Tween(begin: 0, end: 1),
          duration: const Duration(milliseconds: 420),
          curve: Curves.elasticOut,
          builder: (context, v, _) => Transform.scale(
            scale: math.max(v, 0),
            child: Container(
              decoration: const BoxDecoration(shape: BoxShape.circle, color: Palette.cyan),
              child: const Icon(Icons.check_rounded, size: 22, color: Palette.ink),
            ),
          ),
        );
    }
  }
}

/// Something went wrong: what, and what to do about it.
class ProblemPanel extends StatelessWidget {
  const ProblemPanel({super.key, required this.model});
  final AppModel model;

  @override
  Widget build(BuildContext context) {
    final paired = model.pairing != null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(model.problemTitle ?? 'Something went wrong', style: Type.title),
        const SizedBox(height: 10),
        Text(model.problem, style: Type.body),
        const Spacer(),
        if (paired) PrimaryButton('Try again', model.open),
        if (paired) const SizedBox(height: 4),
        paired ? QuietButton('Pair with another computer', model.pairAgain) : PrimaryButton('Try again', model.back),
      ],
    );
  }
}
