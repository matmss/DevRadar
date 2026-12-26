// The map screen's no-profile banner (spec dev/docs/14-mobile-profile-spec.md AC-2): shown while
// GET /devs/me says I have no profile, until "Agora não" (until the next launch or sign-in,
// ProfileContext.js). Not an overlay: pages/Main.js lays it out below the map and the list, so it
// covers neither the search field, the toggle, the search error nor the list rows, and screen
// readers reach it after them.
//
// Large text (spec dev/docs/16-map-screen-usability-spec.md R3 to R6): its texts grow up to
// CONTROL_TEXT_CAP, and the banner, bottom safe area included, is never taller than the
// `maxHeight` Main.js gives it (40% of the map screen). Content that does not fit scrolls inside
// the banner, so both buttons stay reachable and the text is never cut.
import React, { useContext, useRef } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { PROFILE_MESSAGES } from '../services/profile';
import { CONTROL_TEXT_CAP } from '../services/textScale';
import { colors } from '../theme';

// The banner's padding above and below its content, and its top border.
const PADDING_TOP = 12;
const PADDING_BOTTOM = 12;
const BORDER_TOP = 1;
// Whatever the bound, the scrolling part keeps room for one button.
const MIN_SCROLL_HEIGHT = 44;

function BannerButton({ testID, label, onPress, primary = false }) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [primary ? styles.primaryButton : styles.secondaryButton, pressed && styles.pressed]}
    >
      <Text
        style={primary ? styles.primaryButtonText : styles.secondaryButtonText}
        maxFontSizeMultiplier={CONTROL_TEXT_CAP}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * The height left for the banner's scrolling content.
 * @param {number | undefined} maxHeight the whole banner's bound, or undefined for none
 * @param {number} bottomInset
 * @returns {number | undefined}
 */
export function bannerScrollMaxHeight(maxHeight, bottomInset) {
  if (!Number.isFinite(maxHeight)) return undefined;
  return Math.max(MIN_SCROLL_HEIGHT, maxHeight - PADDING_TOP - PADDING_BOTTOM - BORDER_TOP - bottomInset);
}

/**
 * @param {{ onCreate: () => void, onDismiss: () => void, maxHeight?: number }} props
 *   `maxHeight`: the whole banner's maximum height, bottom safe area included (spec 16 R4)
 */
function ProfileBanner({ onCreate, onDismiss, maxHeight }) {
  // The bottom edge of the screen: above the iOS home indicator and the Android navigation bar
  // (the app is edge-to-edge). 0 outside a safe-area provider (tests rendering the map alone).
  const insets = useContext(SafeAreaInsetsContext);
  const bottom = insets ? insets.bottom : 0;
  const scrollMaxHeight = bannerScrollMaxHeight(maxHeight, bottom);
  // When the content does not fit, iOS flashes the scroll indicator once (Android keeps its
  // scrollbar on screen): the user can see that the banner scrolls (spec 16 section 6.4).
  const scroll = useRef(null);
  const flashedFor = useRef(null);
  const onContentSizeChange = (_width, height) => {
    if (scrollMaxHeight === undefined || height <= scrollMaxHeight) {
      flashedFor.current = null;
      return;
    }
    if (flashedFor.current === scrollMaxHeight) return;
    flashedFor.current = scrollMaxHeight;
    if (Platform.OS === 'ios' && scroll.current && scroll.current.flashScrollIndicators) {
      scroll.current.flashScrollIndicators();
    }
  };
  return (
    <View
      testID="profile-banner"
      style={[styles.banner, { paddingBottom: PADDING_BOTTOM + bottom }, maxHeight !== undefined && { maxHeight }]}
    >
      <ScrollView
        testID="profile-banner-scroll"
        ref={scroll}
        style={[styles.scroll, scrollMaxHeight !== undefined && { maxHeight: scrollMaxHeight }]}
        // Does not scroll (or bounce) while everything fits (AC-4).
        alwaysBounceVertical={false}
        persistentScrollbar
        // One tap on "Criar perfil" or "Agora não" works with the search keyboard open.
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={onContentSizeChange}
      >
        <Text testID="profile-banner-text" style={styles.text} maxFontSizeMultiplier={CONTROL_TEXT_CAP}>
          {PROFILE_MESSAGES.banner}
        </Text>
        <View style={styles.actions}>
          <BannerButton testID="profile-banner-create" label={PROFILE_MESSAGES.bannerCreate} onPress={onCreate} primary />
          <BannerButton testID="profile-banner-dismiss" label={PROFILE_MESSAGES.bannerDismiss} onPress={onDismiss} />
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    paddingHorizontal: 20,
    paddingTop: PADDING_TOP,
    backgroundColor: '#FFF',
    borderTopWidth: BORDER_TOP,
    borderTopColor: '#DDD',
  },
  // As tall as its content, up to its maxHeight (a ScrollView grows by default).
  scroll: {
    flexGrow: 0,
  },
  text: {
    fontSize: 16,
    color: '#333',
  },
  // Side by side while they fit, else one under the other (AC-35: large text).
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  primaryButton: {
    marginTop: 10,
    marginRight: 12,
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderRadius: 22,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
    textAlign: 'center',
  },
  secondaryButton: {
    marginTop: 10,
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderRadius: 22,
    borderWidth: 2,
    borderColor: colors.secondary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  secondaryButtonText: {
    color: colors.secondary,
    fontWeight: 'bold',
    fontSize: 16,
    textAlign: 'center',
  },
  pressed: {
    opacity: 0.6,
  },
});

export default ProfileBanner;
