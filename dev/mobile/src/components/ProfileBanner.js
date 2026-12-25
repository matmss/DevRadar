// The map screen's no-profile banner (spec dev/docs/14-mobile-profile-spec.md AC-2): shown while
// GET /devs/me says I have no profile, until "Agora não" (until the next launch or sign-in,
// ProfileContext.js). Not an overlay: pages/Main.js lays it out below the map and the list, so it
// covers neither the search field, the toggle, the search error nor the list rows, and screen
// readers reach it after them.
import React, { useContext } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { PROFILE_MESSAGES } from '../services/profile';
import { colors } from '../theme';

function BannerButton({ testID, label, onPress, primary = false }) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [primary ? styles.primaryButton : styles.secondaryButton, pressed && styles.pressed]}
    >
      <Text style={primary ? styles.primaryButtonText : styles.secondaryButtonText}>{label}</Text>
    </Pressable>
  );
}

/** @param {{ onCreate: () => void, onDismiss: () => void }} props */
function ProfileBanner({ onCreate, onDismiss }) {
  // The bottom edge of the screen: above the iOS home indicator and the Android navigation bar
  // (the app is edge-to-edge). 0 outside a safe-area provider (tests rendering the map alone).
  const insets = useContext(SafeAreaInsetsContext);
  const bottom = insets ? insets.bottom : 0;
  return (
    <View testID="profile-banner" style={[styles.banner, { paddingBottom: 12 + bottom }]}>
      <Text testID="profile-banner-text" style={styles.text}>{PROFILE_MESSAGES.banner}</Text>
      <View style={styles.actions}>
        <BannerButton testID="profile-banner-create" label={PROFILE_MESSAGES.bannerCreate} onPress={onCreate} primary />
        <BannerButton testID="profile-banner-dismiss" label={PROFILE_MESSAGES.bannerDismiss} onPress={onDismiss} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    paddingHorizontal: 20,
    paddingTop: 12,
    backgroundColor: '#FFF',
    borderTopWidth: 1,
    borderTopColor: '#DDD',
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
