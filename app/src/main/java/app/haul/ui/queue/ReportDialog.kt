package app.haul.ui.queue

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.haul.ui.components.ButtonKind
import app.haul.ui.components.HButton
import app.haul.ui.components.HaulDialog
import app.haul.ui.components.ShapeMd
import app.haul.ui.components.SnackState
import app.haul.ui.components.T
import app.haul.ui.components.sans
import app.haul.ui.theme.Haul
import app.haul.util.Pretty

private val EMAIL = Regex("""^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$""")

/** "Send report" on a failed download: an optional note and email, then it goes to the website's Failures page. */
@Composable
fun ReportDialog(vm: QueueViewModel, snack: SnackState) {
    val c = Haul.colors
    val item = vm.reporting
    HaulDialog(item != null, { if (!vm.reportSending) vm.reporting = null }) {
        if (item == null) return@HaulDialog
        var note by remember(item.id) { mutableStateOf("") }
        var email by remember(item.id) { mutableStateOf("") }
        val emailOk = email.isBlank() || EMAIL.matches(email.trim())
        T("Send a report", Haul.type.headline, c.textHi)
        Spacer(Modifier.height(8.dp))
        T(
            "We'll get the link (${Pretty.shortUrl(item.url)}), the error, your settings for this download, " +
                "and the app, yt-dlp and Android versions, so we can fix it.",
            sans(13.sp, lineHeight = 19.sp), c.textMid,
        )
        Spacer(Modifier.height(14.dp))
        Field(note, { note = it.take(1000) }, "What happened? (optional)", minHeight = 88.dp, single = false)
        Spacer(Modifier.height(10.dp))
        Field(email, { email = it.take(200) }, "Email for a reply (optional)", keyboard = KeyboardType.Email, bad = !emailOk)
        if (!emailOk) T("That email address doesn't look right.", sans(12.sp), c.err, Modifier.padding(top = 6.dp))
        Spacer(Modifier.height(18.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HButton("Cancel", { vm.reporting = null }, Modifier.weight(1f), kind = ButtonKind.Secondary, height = 44.dp, enabled = !vm.reportSending)
            HButton(
                if (vm.reportSending) "Sending…" else "Send report",
                { vm.sendReport(item, note.trim(), email.trim()) { snack.show(it) } },
                Modifier.weight(1f),
                height = 44.dp,
                enabled = emailOk && !vm.reportSending,
            )
        }
    }
}

@Composable
private fun Field(
    value: String,
    onChange: (String) -> Unit,
    placeholder: String,
    minHeight: androidx.compose.ui.unit.Dp = 22.dp,
    single: Boolean = true,
    keyboard: KeyboardType = KeyboardType.Text,
    bad: Boolean = false,
) {
    val c = Haul.colors
    BasicTextField(
        value = value,
        onValueChange = onChange,
        singleLine = single,
        textStyle = sans(15.sp).copy(color = c.textHi),
        cursorBrush = SolidColor(c.signal),
        keyboardOptions = KeyboardOptions(keyboardType = keyboard, imeAction = if (single) ImeAction.Done else ImeAction.Default),
        modifier = Modifier
            .fillMaxWidth()
            .clip(ShapeMd)
            .background(c.surface1, ShapeMd)
            .border(1.dp, if (bad) c.err else c.divider, ShapeMd)
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .heightIn(min = minHeight),
        decorationBox = { inner ->
            androidx.compose.foundation.layout.Box {
                if (value.isEmpty()) T(placeholder, sans(15.sp), c.textLow)
                inner()
            }
        },
    )
}
