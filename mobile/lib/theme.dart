import 'package:flutter/material.dart';

/// The colours of the AgentWatch robot: its visor, its glowing eyes, its antenna.
abstract final class Palette {
  static const ink = Color(0xFF141833);
  static const screen = Color(0xFF1C2040);
  static const lift = Color(0xFF262B54);
  static const blue = Color(0xFF0078D4);
  static const cyan = Color(0xFF8FF0FF);
  static const gold = Color(0xFFFFD66B);
  static const shell = Color(0xFFF4F7FB);
  static const mist = Color(0xFF9AA3C7);
  static const alert = Color(0xFFFF9F8A);
}

const _family = 'Bricolage';

TextStyle _type(double size, double weight, {Color color = Palette.shell, double? height, double spacing = 0}) =>
    TextStyle(
      fontFamily: _family,
      fontSize: size,
      height: height,
      letterSpacing: spacing,
      color: color,
      fontVariations: [FontVariation('wght', weight), const FontVariation('wdth', 96)],
    );

abstract final class Type {
  static final display = _type(34, 720, height: 1.08, spacing: -0.6);
  static final title = _type(24, 680, height: 1.15, spacing: -0.3);
  static final body = _type(16.5, 430, color: Palette.mist, height: 1.45);
  static final bodyStrong = _type(16.5, 600, height: 1.4);
  static final small = _type(14, 450, color: Palette.mist, height: 1.4);
  static final button = _type(17, 640);
  static final mono = const TextStyle(fontFamily: 'monospace', fontSize: 13, color: Palette.mist, height: 1.4);
}

ThemeData buildTheme() => ThemeData(
      brightness: Brightness.dark,
      useMaterial3: true,
      fontFamily: _family,
      scaffoldBackgroundColor: Palette.ink,
      colorScheme: const ColorScheme.dark(
        primary: Palette.blue,
        secondary: Palette.cyan,
        surface: Palette.screen,
        error: Palette.alert,
      ),
      textSelectionTheme: const TextSelectionThemeData(cursorColor: Palette.cyan),
    );
