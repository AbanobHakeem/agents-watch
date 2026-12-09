package dev.agentwatch.phone

import android.content.Context
import android.util.Log

/**
 * Keeps the last crash, so the next launch can show it instead of closing again with no word.
 * The text names the code that failed; it holds nothing about your agents.
 */
object CrashReport {
    private const val PREFS = "crash"

    fun install(context: Context) {
        val app = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                // commit(), not apply(): the process is about to end.
                app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString("text", "Thread: ${thread.name}\n" + Log.getStackTraceString(error).take(6000))
                    .commit()
            } catch (_: Throwable) {
                // Nothing more can be done.
            }
            previous?.uncaughtException(thread, error)
        }
    }

    fun last(context: Context): String? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("text", null)

    fun clear(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
    }
}
