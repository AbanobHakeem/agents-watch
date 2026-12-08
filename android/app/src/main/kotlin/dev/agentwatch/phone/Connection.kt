package dev.agentwatch.phone

import android.content.Context
import android.net.Uri
import android.os.Build
import org.json.JSONObject
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

/**
 * The computer this phone is paired with. Your computer made its own certificate, so no
 * authority vouches for it: instead the app trusts exactly the certificate whose fingerprint
 * came with the pairing code, and nothing else.
 */
data class Pairing(val url: String, val fingerprint: String, val token: String) {
    val host: String get() = Uri.parse(url).host.orEmpty()
}

class PairingProblem(message: String) : Exception(message)

object Connection {
    private const val PREFS = "pairing"

    fun load(context: Context): Pairing? {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val url = prefs.getString("url", null) ?: return null
        val fingerprint = prefs.getString("fingerprint", null) ?: return null
        val token = prefs.getString("token", null) ?: return null
        return Pairing(url, fingerprint, token)
    }

    fun save(context: Context, pairing: Pairing) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("url", pairing.url)
            .putString("fingerprint", pairing.fingerprint)
            .putString("token", pairing.token)
            .apply()
    }

    fun forget(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
    }

    /** The SHA-256 fingerprint as AgentWatch shows it: AB:CD:… */
    fun fingerprint(cert: X509Certificate): String =
        MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString(":") { "%02X".format(it) }

    fun open(url: String, fingerprint: String, path: String): HttpsURLConnection {
        val trust = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
                throw CertificateException("no client certificates")

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                if (chain.isEmpty() || !fingerprint(chain[0]).equals(fingerprint, ignoreCase = true)) {
                    throw CertificateException("not the paired computer's certificate")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val host = Uri.parse(url).host
        return (URL(url + path).openConnection() as HttpsURLConnection).apply {
            sslSocketFactory = tls.socketFactory
            // The certificate is pinned, so the name only has to be the address we paired with.
            hostnameVerifier = HostnameVerifier { name, _ -> name == host }
            connectTimeout = 6_000
            readTimeout = 8_000
        }
    }

    /**
     * Swaps the code from the QR for this phone's own token. The link looks like
     * https://192.168.1.20:7319/#pair=CODE&fp=AB:CD:…
     */
    fun pair(link: String): Pairing {
        val uri = Uri.parse(link.trim())
        if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.encodedFragment == null) {
            throw PairingProblem("That is not an AgentWatch pairing code. On your computer, press Phone, then Pair a phone.")
        }
        val params = Uri.parse("x:?" + uri.encodedFragment)
        val code = params.getQueryParameter("pair")
            ?: throw PairingProblem("That is not an AgentWatch pairing code. On your computer, press Phone, then Pair a phone.")
        val fingerprint = params.getQueryParameter("fp")
            ?: throw PairingProblem("This code comes from an older AgentWatch. Update AgentWatch on your computer, then make a new code.")
        val url = "https://${uri.encodedAuthority}/"

        try {
            val conn = open(url, fingerprint, "api/pair")
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            val name = listOf(Build.MANUFACTURER.replaceFirstChar { it.uppercase() }, Build.MODEL).distinct().joinToString(" ")
            conn.outputStream.use { it.write(JSONObject().put("code", code).put("name", name).toString().toByteArray()) }
            return when (conn.responseCode) {
                201 -> Pairing(url, fingerprint, JSONObject(conn.inputStream.bufferedReader().readText()).getString("token"))
                401 -> throw PairingProblem("That code is wrong, used or too old. Make a new one on your computer.")
                else -> throw PairingProblem("Your computer refused to pair (${conn.responseCode}). Make a new code and try again.")
            }
        } catch (e: PairingProblem) {
            throw e
        } catch (e: Exception) {
            throw PairingProblem(explain(e))
        }
    }

    fun explain(e: Exception): String = when (e) {
        is SSLException -> "Your computer's certificate does not match the code. Make a new code on your computer and scan it again."
        is ConnectException, is SocketTimeoutException, is UnknownHostException ->
            "Could not reach your computer. Check that this phone is on the same network, and that AgentWatch was started with --phone."
        else -> "Could not connect: ${e.message ?: e.javaClass.simpleName}"
    }

    /** How many agents need you: (needs you, waiting for your turn). Null after the computer removed this phone. */
    fun attention(pairing: Pairing): Pair<Int, Int>? {
        val conn = open(pairing.url, pairing.fingerprint, "api/attention")
        conn.setRequestProperty("Authorization", "Bearer ${pairing.token}")
        if (conn.responseCode == HttpURLConnection.HTTP_UNAUTHORIZED) return null
        if (conn.responseCode != 200) throw IllegalStateException("status ${conn.responseCode}")
        val reply = JSONObject(conn.inputStream.bufferedReader().readText())
        return reply.optInt("needsYou") to reply.optInt("yourTurn")
    }
}
