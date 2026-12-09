// ignore_for_file: deprecated_member_use
// The relay sends to the FCM registration token. The newer register() API hands out an Installation
// ID instead, which the relay's send call does not take, so the token calls stay.
import 'dart:async';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'pairing.dart';
import 'transport.dart';

/// Push notifications through Firebase. Your computer asks AgentWatch's relay to wake this phone when
/// an agent needs you; the push says only that, and this shows it as a notification.
class Push {
  Push._();

  /// Only the phone apps have Firebase set up (the web version just shows how things look).
  static bool get supported => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  static const _channel = AndroidNotificationChannel(
    'needs-you',
    'Agents that need you',
    description: 'When an agent is waiting for you',
    importance: Importance.high,
  );

  static var _ready = false;
  static StreamSubscription<String>? _refresh;

  /// Sets up Firebase and the notification channel, and lets pushes arrive while the app is closed.
  static Future<void> init() async {
    if (!supported || _ready) return;
    try {
      await Firebase.initializeApp();
      FirebaseMessaging.onBackgroundMessage(onBackgroundMessage);
      await _notifications().resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()?.createNotificationChannel(_channel);
      _ready = true;
    } catch (e) {
      debugPrint('Push is not available: $e');
    }
  }

  static FlutterLocalNotificationsPlugin _notifications() => FlutterLocalNotificationsPlugin();

  /// Asks to show notifications, gets this phone's push ID, and gives it to the computer.
  static Future<void> register(Pairing pairing) async {
    if (!_ready) return;
    try {
      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission();
      final token = await messaging.getToken();
      if (token != null) await Transport.instance.registerPush(pairing, token);
      // Firebase can change the ID later; the computer must hear about it.
      await _refresh?.cancel();
      _refresh = messaging.onTokenRefresh.listen((t) => unawaited(Transport.instance.registerPush(pairing, t)));
    } catch (e) {
      debugPrint('Could not register for push: $e');
    }
  }
}

/// Runs in the background when a push arrives and the app is closed.
@pragma('vm:entry-point')
Future<void> onBackgroundMessage(RemoteMessage message) async {
  if (message.data['kind'] != 'needs-you') return;
  // A few seconds to ask the computer; if it can't be reached, the push alone still says enough.
  final pairing = await PairingStore().load();
  if (pairing == null) return;
  final count = await Transport.instance.attention(pairing);
  if (count == 0) return; // answered already
  final plugin = Push._notifications();
  await plugin.initialize(settings: const InitializationSettings(android: AndroidInitializationSettings('ic_notify')));
  await plugin.show(
    id: 1,
    title: 'An agent needs you',
    body: switch (count) {
      null => 'Open AgentWatch to see which one.',
      1 => 'An agent is asking a question or waiting for approval.',
      _ => '$count agents are asking or waiting for approval.',
    },
    notificationDetails: NotificationDetails(
      android: AndroidNotificationDetails(Push._channel.id, Push._channel.name, channelDescription: Push._channel.description, importance: Importance.high, priority: Priority.high, color: const Color(0xFF0078D4)),
    ),
  );
}
