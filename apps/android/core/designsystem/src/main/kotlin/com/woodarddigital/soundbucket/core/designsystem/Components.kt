package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Page shell for auth-style screens: scrolls on a phone, and sits in a centred card on a tablet
 * (docs/THEMES-SPEC.md section 5: "Login/Setup/Enrol/Invite: centred card on tablet/desktop").
 */
@Composable
fun SbAuthScreen(
    modifier: Modifier = Modifier,
    topPadding: androidx.compose.ui.unit.Dp = 72.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = SbTheme.colors
    BoxWithConstraints(
        modifier
            .fillMaxSize()
            .background(c.bg)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .imePadding(),
        contentAlignment = Alignment.TopCenter,
    ) {
        val wide = maxWidth >= 700.dp
        val card = if (wide) {
            Modifier
                .padding(vertical = 48.dp)
                .widthIn(max = 480.dp)
                .fillMaxWidth()
                .background(c.surface, RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(8).dp))
                .border(1.dp, c.border, RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(8).dp))
        } else {
            Modifier.fillMaxWidth()
        }
        Column(
            Modifier
                .then(card)
                .verticalScroll(rememberScrollState())
                .padding(start = 24.dp, end = 24.dp, top = if (wide) 32.dp else topPadding, bottom = 24.dp),
            content = content,
        )
    }
}

@Composable
fun SbWordmark() {
    val c = SbTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        SbLogo()
        Text(
            "SoundBucket",
            color = c.text,
            style = androidx.compose.material3.MaterialTheme.typography.displaySmall,
        )
    }
}

@Composable
fun SbTitle(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier.semantics { heading() },
        color = SbTheme.colors.text,
        style = androidx.compose.material3.MaterialTheme.typography.headlineMedium,
    )
}

@Composable
fun SbBodyText(text: String, modifier: Modifier = Modifier, muted: Boolean = false) {
    Text(
        text,
        modifier,
        color = if (muted) SbTheme.colors.muted else SbTheme.colors.text2,
        style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
    )
}

@Composable
fun SbCaption(text: String, modifier: Modifier = Modifier, center: Boolean = false) {
    Text(
        text,
        modifier,
        color = SbTheme.colors.muted,
        style = androidx.compose.material3.MaterialTheme.typography.labelSmall,
        textAlign = if (center) TextAlign.Center else null,
    )
}

@Composable
fun SbErrorBanner(message: String, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Row(
        modifier
            .fillMaxWidth()
            .background(c.dangerBg, RoundedCornerShape(10.dp))
            .border(1.dp, c.dangerBorder, RoundedCornerShape(10.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .semantics { contentDescription = "Error: $message" }
            .testTag("error-banner"),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SbIconView(SbIcon.Alert, c.dangerText, Modifier.padding(top = 1.dp), size = 18.dp)
        Text(message, color = c.dangerText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 20.sp)
    }
}

/** Label above a 48 dp field, as in the mockups. Pass [password] for the show/hide eye. */
@Composable
fun SbTextField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = label,
    password: Boolean = false,
    mono: Boolean = false,
    keyboardType: KeyboardType = KeyboardType.Text,
    imeAction: androidx.compose.ui.text.input.ImeAction = androidx.compose.ui.text.input.ImeAction.Next,
    onImeAction: (() -> Unit)? = null,
    enabled: Boolean = true,
    supporting: String? = null,
    focusRequester: FocusRequester? = null,
) {
    val c = SbTheme.colors
    var hidden by remember { mutableStateOf(true) }
    var focused by remember { mutableStateOf(false) }
    Column(modifier) {
        Text(label, color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(bottom = 6.dp))
        Box(
            Modifier
                .fillMaxWidth()
                .height(48.dp)
                .background(c.surface, RoundedCornerShape(10.dp))
                .border(1.dp, if (focused) c.text else c.border, RoundedCornerShape(10.dp)),
            contentAlignment = Alignment.CenterStart,
        ) {
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                enabled = enabled,
                singleLine = true,
                textStyle = TextStyle(
                    color = c.text,
                    fontSize = 16.sp,
                    fontFamily = if (mono) SbFonts.mono else SbFonts.body(SbTheme.theme),
                ),
                cursorBrush = SolidColor(c.accent),
                visualTransformation = if (password && hidden) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardOptions = KeyboardOptions(
                    keyboardType = if (password) KeyboardType.Password else keyboardType,
                    imeAction = imeAction,
                    autoCorrectEnabled = false,
                ),
                keyboardActions = KeyboardActions(onAny = { onImeAction?.invoke() }),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 14.dp, end = if (password) 52.dp else 14.dp)
                    .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                    .onFocusChanged { focused = it.isFocused },
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (value.isEmpty()) Text(placeholder, color = c.dim, fontSize = 16.sp)
                        inner()
                    }
                },
            )
            if (password) {
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .size(44.dp)
                        .clickable(role = Role.Button) { hidden = !hidden }
                        .semantics { contentDescription = if (hidden) "Show password" else "Hide password" },
                    contentAlignment = Alignment.Center,
                ) { SbIconView(if (hidden) SbIcon.Eye else SbIcon.EyeOff, c.muted) }
            }
        }
        if (supporting != null) SbCaption(supporting, Modifier.padding(top = 8.dp))
    }
}

/** Six boxes over one hidden numeric field, like the TOTP mockup. */
@Composable
fun SbOtpField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    length: Int = 6,
    onComplete: (() -> Unit)? = null,
    focusRequester: FocusRequester? = null,
) {
    val c = SbTheme.colors
    var focused by remember { mutableStateOf(false) }
    Box(modifier.fillMaxWidth().height(56.dp)) {
        Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            repeat(length) { i ->
                val active = focused && i == value.length.coerceAtMost(length - 1)
                Box(
                    Modifier
                        .weight(1f)
                        .fillMaxSize()
                        .background(c.surface, RoundedCornerShape(10.dp))
                        .border(1.dp, if (active) c.accent else c.border, RoundedCornerShape(10.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        value.getOrNull(i)?.toString() ?: "",
                        color = c.text,
                        fontSize = 24.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = SbFonts.mono,
                    )
                }
            }
        }
        BasicTextField(
            value = value,
            onValueChange = { raw ->
                val digits = raw.filter(Char::isDigit).take(length)
                onValueChange(digits)
                if (digits.length == length) onComplete?.invoke()
            },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
            textStyle = TextStyle(color = androidx.compose.ui.graphics.Color.Transparent),
            cursorBrush = SolidColor(androidx.compose.ui.graphics.Color.Transparent),
            modifier = Modifier
                .fillMaxSize()
                .alpha(0.01f)
                .semantics { contentDescription = "$length-digit code" }
                .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                .onFocusChanged { focused = it.isFocused },
        )
    }
}

@Composable
fun SbPrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
) {
    val c = SbTheme.colors
    val active = enabled && !loading
    Box(
        modifier
            .fillMaxWidth()
            .height(52.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .background(c.accent, RoundedCornerShape(12.dp))
            .clickable(enabled = active, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        if (loading) {
            CircularProgressIndicator(Modifier.size(22.dp), color = c.onAccent, strokeWidth = 2.5.dp)
        } else {
            Text(text, color = c.onAccent, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        }
    }
}

@Composable
fun SbSecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
) {
    val c = SbTheme.colors
    Box(
        modifier
            .fillMaxWidth()
            .height(52.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .border(BorderStroke(1.dp, c.borderStrong), RoundedCornerShape(12.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        if (loading) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(20.dp), color = c.accent, strokeWidth = 2.5.dp)
                Text(text, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        } else {
            Text(text, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        }
    }
}

/** An accent-coloured text link with a 44 dp touch target. */
@Composable
fun SbLink(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, muted: Boolean = false) {
    val c = SbTheme.colors
    Box(
        modifier
            .heightIn(min = 44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (muted) c.muted else c.accentText,
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
fun SbBackButton(onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier
            .size(44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Back" },
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.Back, SbTheme.colors.text) }
}

/** A surface card in the theme's radius, with the Classic light shadow. */
@Composable
fun SbCard(
    modifier: Modifier = Modifier,
    borderColor: androidx.compose.ui.graphics.Color = SbTheme.colors.border,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(8).dp)
    Column(
        modifier
            .fillMaxWidth()
            .shadow(SbTheme.shape.cardShadowDp.dp, shape)
            .background(c.surface, shape)
            .border(1.dp, borderColor, shape)
            .padding(14.dp),
        content = content,
    )
}

@Composable
fun SbSpacer(height: Int) = Spacer(Modifier.height(height.dp))

@Composable
fun SbBottomInsetSpacer() = Spacer(Modifier.navigationBarsPadding())
