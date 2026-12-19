// companion-shell —— 计数通知（S01 §4.2 P11–P12、§4.6）：只渲染「Kordox：N 项待你处理」，不携带载荷中的任何内容；
// tag 与 sw.ts 相同（kordox-pending，新通知覆盖旧通知）；点按是显式、不可变的 PendingIntent，路由常量固定为 inbox。

package com.daoxuan233.kordox.companion.push

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.daoxuan233.kordox.companion.R

object PushNotifier {
    /** 通知点按 → MainActivity 的固定动作；插件据此发 openRoute {route: 'inbox'}（不读取通知内容）。 */
    const val ACTION_OPEN_INBOX: String = "com.daoxuan233.kordox.companion.action.OPEN_INBOX"

    /**
     * 点按目标：主 Activity 的类名（显式组件）。以类名而非类引用书写：Kotlin 编译期的 Java 源码模型不还原 MainActivity
     * 基类名的 Unicode 转义（见 MainActivity.java 文件头），引用该类会使 Kotlin 编译失败。
     */
    private const val MAIN_ACTIVITY = "com.daoxuan233.kordox.companion.MainActivity"

    private const val CHANNEL_ID = PushCount.NOTIFICATION_TAG
    private const val NOTIFICATION_ID = 1

    @JvmStatic
    fun show(context: Context, rendering: PushCount.PushRendering) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return
        ensureChannel(context)
        val open = Intent(ACTION_OPEN_INBOX)
            .setClassName(context, MAIN_ACTIVITY)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val contentIntent = PendingIntent.getActivity(
            context,
            0,
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_kordox)
            .setContentTitle(rendering.title)
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        try {
            manager.notify(rendering.tag, NOTIFICATION_ID, notification)
        } catch (error: SecurityException) {
            // 授权在两次检查之间被撤销：静默放弃本条通知（收件箱不依赖推送，S01 §4.5）。
        }
    }

    private fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.push_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT,
        )
        channel.description = context.getString(R.string.push_channel_description)
        manager.createNotificationChannel(channel)
    }
}
