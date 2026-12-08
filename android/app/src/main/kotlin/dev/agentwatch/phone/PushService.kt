package dev.agentwatch.phone

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Push notifications through Firebase. Your computer asks AgentWatch's relay to wake this phone
 * when an agent needs you; the push says only that. The app then asks your computer, over the
 * paired connection, how many agents need you.
 */
class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["kind"] != "needs-you") return
        val pairing = Connection.load(this) ?: return
        // A few seconds to ask the computer; if it cannot be reached, the push alone still says enough.
        val count = try {
            Connection.attention(pairing).also { if (it == null) Connection.forget(this) }?.first
        } catch (e: Exception) {
            null
        }
        if (Connection.load(this) == null) return
        if (count == 0) return // answered already
        WatchService.notifyNeedsYou(this, count)
    }

    override fun onNewToken(token: String) {
        Connection.load(this)?.let { pairing -> thread { Push.send(this, pairing, token) } }
    }
}

object Push {
    private const val PREFS = "push"

    /** Whether this build has Firebase set up (it needs the project's google-services.json). */
    fun available(): Boolean = try {
        FirebaseApp.getInstance()
        true
    } catch (e: IllegalStateException) {
        false
    }

    /** True once the computer said it will push to this phone, so the app need not check by itself. */
    fun active(context: Context): Boolean =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("active", false)

    private fun setActive(context: Context, on: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("active", on).apply()
    }

    /** Gets this phone's push ID and gives it to the computer. `done(true)` when pushes will come. */
    fun register(context: Context, pairing: Pairing, done: (Boolean) -> Unit) {
        if (!available()) return done(false)
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { token -> thread { done(send(context, pairing, token)) } }
            .addOnFailureListener { done(false) }
    }

    fun send(context: Context, pairing: Pairing, token: String): Boolean {
        val on = try {
            val conn = Connection.open(pairing.url, pairing.fingerprint, "api/push")
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Authorization", "Bearer ${pairing.token}")
            conn.outputStream.use { it.write(JSONObject().put("token", token).toString().toByteArray()) }
            conn.responseCode == 200 && JSONObject(conn.inputStream.bufferedReader().readText()).optBoolean("push")
        } catch (e: Exception) {
            // Not reachable now: keep what we knew, and try again next time the app opens.
            return active(context)
        }
        setActive(context, on)
        return on
    }

    fun forget(context: Context) = setActive(context, false)
}
