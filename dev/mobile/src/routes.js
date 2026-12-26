import React from 'react';
import { ActivityIndicator, Text, TouchableOpacity, View, StyleSheet, useWindowDimensions } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { HeaderTitle } from '@react-navigation/elements';

import Main from './pages/Main'
import MyProfile from './pages/MyProfile'
import Profile from './pages/Profile'
import SignIn from './pages/SignIn'
import SessionUnavailable from './pages/SessionUnavailable'
import { ProfileProvider } from './ProfileContext';
import { useSession } from './SessionContext';
import { PROFILE_MESSAGES } from './services/profile';
import { STATUS } from './services/sessionState';
import { HEADER_TEXT_CAP, headerShowsUsername, headerUsernameMaxWidth, textScaleKey } from './services/textScale';
import { colors } from './theme';

const Stack = createNativeStackNavigator();

// Header of the map: who is signed in, "Meu perfil" and "Sair" (spec 14 AC-35, AC-36; spec 16 R7 to
// R10). The two buttons come first for the header's width: they never shrink and their text grows
// up to HEADER_TEXT_CAP (a native navigation bar has a fixed height). The login may truncate, and
// above font scale 1.3 it is not shown at all ("Meu perfil" says who is signed in); its maximum width
// leaves the title and the buttons their room (headerUsernameMaxWidth). The font scale
// is read on every render, so a text size change made while the app is open applies on return;
// the whole right side mounts again at a new scale, or iOS keeps its old, clipped boxes (QA-MS-6).
export function SessionHeader({ navigation }) {
  const { state, signOut } = useSession();
  const { fontScale, width } = useWindowDimensions();
  // At most what leaves "DevRadar" and both buttons their width (R8); none without room.
  const usernameWidth = headerUsernameMaxWidth(width, fontScale);
  return (
    <View key={textScaleKey('header-right', fontScale)} style={styles.header}>
      {state.user && headerShowsUsername(fontScale) && usernameWidth > 0 ? (
        <Text
          testID="signed-in-username"
          style={[styles.username, { maxWidth: usernameWidth }]}
          numberOfLines={1}
          maxFontSizeMultiplier={HEADER_TEXT_CAP}
        >
          {state.user.github_username}
        </Text>
      ) : null}
      <TouchableOpacity
        testID="my-profile-button"
        accessibilityRole="button"
        accessibilityLabel={PROFILE_MESSAGES.title}
        onPress={() => navigation.navigate('MyProfile')}
        style={styles.headerButton}
      >
        <Text style={styles.headerButtonText} maxFontSizeMultiplier={HEADER_TEXT_CAP}>{PROFILE_MESSAGES.title}</Text>
      </TouchableOpacity>
      <TouchableOpacity testID="sign-out-button" accessibilityRole="button" onPress={signOut} style={styles.headerButton}>
        <Text style={styles.headerButtonText} maxFontSizeMultiplier={HEADER_TEXT_CAP}>Sair</Text>
      </TouchableOpacity>
    </View>
  );
}

// The map's title, "DevRadar": a custom title so that its growth is capped like the header's
// buttons (the native title has no cap). React Navigation's own title text, so it looks like the
// native one at default size; on one line, giving way to the buttons on narrow screens (R8). Mounts
// again at a new font scale, like the right side (QA-MS-6).
export function MapHeaderTitle({ children, tintColor }) {
  const { fontScale } = useWindowDimensions();
  return (
    <HeaderTitle
      key={textScaleKey('header-title', fontScale)}
      testID="map-header-title"
      tintColor={tintColor}
      numberOfLines={1}
      maxFontSizeMultiplier={HEADER_TEXT_CAP}
      style={styles.title}
    >
      {children}
    </HeaderTitle>
  );
}

// Signed in: the map, "Meu perfil" and GitHub profiles. Otherwise only the sign-in screen (or
// "unavailable"), so no protected screen can be reached without a session (React Navigation's
// auth-flow pattern). "MyProfile" is the user's own DevRadar profile (spec 14); "Profile" stays the
// GitHub WebView. Opening either keeps the map mounted underneath (a stack), so going back finds
// its region, search and live subscription as they were.
function Routes() {
  const { state } = useSession();

  if (state.status === STATUS.LOADING) {
    return (
      <View testID="session-loading" style={styles.loading}>
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={styles.loadingText}>Carregando...</Text>
      </View>
    );
  }

  let screens;
  if (state.status === STATUS.SIGNED_IN) {
    screens = (
      <>
        <Stack.Screen
          name="Main"
          component={Main}
          options={({ navigation }) => ({
            title: 'DevRadar',
            headerTitle: (props) => <MapHeaderTitle {...props} />,
            headerRight: () => <SessionHeader navigation={navigation} />,
          })}
        />
        <Stack.Screen name="MyProfile" component={MyProfile} options={{ title: PROFILE_MESSAGES.title }} />
        <Stack.Screen name="Profile" component={Profile} options={{ title: 'Perfil GitHub' }} />
      </>
    );
  } else if (state.status === STATUS.UNAVAILABLE) {
    screens = <Stack.Screen name="SessionUnavailable" component={SessionUnavailable} options={{ title: 'DevRadar' }} />;
  } else {
    screens = <Stack.Screen name="SignIn" component={SignIn} options={{ title: 'DevRadar' }} />;
  }

  return (
    <ProfileProvider session={state.status === STATUS.SIGNED_IN ? state.user : null}>
      <NavigationContainer>
        <Stack.Navigator
          screenOptions={{
            headerTintColor: '#FFF',
            headerBackTitleVisible: false,
            headerStyle: {
              backgroundColor: colors.primary
            }
          }}
        >
          {screens}
        </Stack.Navigator>
      </NavigationContainer>
    </ProfileProvider>
  );
}

const styles = StyleSheet.create({
  title: {
    flexShrink: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
  },
  username: {
    color: '#FFF',
    marginRight: 8,
    flexShrink: 1,
  },
  headerButton: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 8,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  headerButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 16,
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingText: {
    marginTop: 10,
    color: '#666',
  },
});

export default Routes;
