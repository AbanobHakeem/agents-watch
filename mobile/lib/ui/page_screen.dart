import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:webview_flutter/webview_flutter.dart';
import '../core/app_model.dart';
import '../core/transport.dart';
import '../theme.dart';
import 'robot.dart';

/// The computer's own page, through the proxy on this phone. The app holds no copy of it: it is
/// always the same version as the computer's.
class PageScreen extends StatefulWidget {
  const PageScreen({super.key, required this.model});
  final AppModel model;

  @override
  State<PageScreen> createState() => _PageScreenState();
}

class _PageScreenState extends State<PageScreen> {
  late final WebViewController _web;
  var _loaded = false;

  @override
  void initState() {
    super.initState();
    final pairing = widget.model.pairing!;
    _web = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(Palette.ink)
      ..setNavigationDelegate(NavigationDelegate(
        // Only the computer's page opens in here; anything else is refused.
        onNavigationRequest: (r) => Uri.tryParse(r.url)?.host == '127.0.0.1' ? NavigationDecision.navigate : NavigationDecision.prevent,
        // The computer made its own certificate: only the one this phone paired with is accepted.
        onSslAuthError: (error) {
          final der = error.certificate?.data;
          if (der != null && Transport.instance.trusts(pairing, der)) {
            error.proceed();
          } else {
            error.cancel();
            widget.model.fail('This is not your computer', 'The computer that answered has a different certificate than the one you paired with. If AgentWatch made a new one, pair again.');
          }
        },
        onWebResourceError: (e) {
          if (e.isForMainFrame ?? true) {
            widget.model.fail("Can't reach your computer", 'Check that it is on and online, and that AgentWatch has phone access turned on.');
          }
        },
        onPageFinished: (_) {
          if (mounted) setState(() => _loaded = true);
        },
      ))
      // The fragment hands the page this phone's token; it never leaves the phone.
      ..loadRequest(Uri.parse('${widget.model.pageUrl}#device=${Uri.encodeComponent(pairing.token)}'));
  }

  @override
  Widget build(BuildContext context) => PopScope(
        canPop: false,
        onPopInvokedWithResult: (didPop, _) async {
          if (didPop) return;
          if (await _web.canGoBack()) {
            await _web.goBack();
          } else {
            await SystemNavigator.pop();
          }
        },
        child: Scaffold(
          backgroundColor: Palette.ink,
          body: SafeArea(
            child: Stack(children: [
              WebViewWidget(controller: _web),
              // The robot covers the page while it loads, then steps aside.
              IgnorePointer(
                ignoring: _loaded,
                child: AnimatedOpacity(
                  opacity: _loaded ? 0 : 1,
                  duration: const Duration(milliseconds: 450),
                  child: const ColoredBox(color: Palette.ink, child: Center(child: Robot(mood: Mood.working, size: 140))),
                ),
              ),
            ]),
          ),
        ),
      );
}
