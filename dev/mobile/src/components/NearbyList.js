// The map screen's list view (spec dev/docs/12-nearby-list-spec.md, BUG-017): the devs the map
// shows, as views that screen readers and E2E tests can reach on both platforms (Google Maps draws
// Android markers and callouts itself). Main.js passes the devs already sorted.
import React, { memo } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { githubLoginOf } from '../services/githubLogin';
import {
  NEARBY_MESSAGES,
  bioOf,
  displayNameOf,
  profileAccessibilityLabel,
  rowAccessibilityLabel,
  techsTextOf,
} from '../services/nearbyList';
import { colors } from '../theme';

// One row, two screen-reader stops: the dev's details as one element, then the profile button.
// The row itself is not touchable (spec Q4): only the button opens the profile, and a displaced or
// invalid login (services/githubLogin.js) has no button at all.
const NearbyRow = memo(function NearbyRow({ dev, onOpenProfile }) {
  const id = dev._id;
  const login = githubLoginOf(dev);
  const bio = bioOf(dev);
  return (
    <View testID={`nearby-item-${id}`} style={styles.row}>
      <View accessible accessibilityLabel={rowAccessibilityLabel(dev)} style={styles.details}>
        <Text testID={`nearby-item-name-${id}`} style={styles.name}>{displayNameOf(dev)}</Text>
        <Text testID={`nearby-item-techs-${id}`} style={styles.techs}>{techsTextOf(dev)}</Text>
        {bio ? <Text testID={`nearby-item-bio-${id}`} style={styles.bio} numberOfLines={3}>{bio}</Text> : null}
        {login ? null : (
          <Text testID={`nearby-item-no-profile-${id}`} style={styles.bio}>{NEARBY_MESSAGES.noProfile}</Text>
        )}
      </View>
      {login ? (
        <TouchableOpacity
          testID={`nearby-item-profile-${id}`}
          accessibilityRole="button"
          accessibilityLabel={profileAccessibilityLabel(dev)}
          onPress={() => onOpenProfile(login)}
          style={styles.profileButton}
        >
          <Text style={styles.profileButtonText}>{NEARBY_MESSAGES.openProfile}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
});

const keyOf = (dev) => String(dev._id);

/**
 * @param {{ devs: object[], onOpenProfile: (login: string) => void, header?: React.ReactNode }} props
 *   `devs` in the order to show (Main.js sorts them nearest first); `header` above the rows (the
 *   search error), fixed: it does not scroll away with them
 */
function NearbyList({ devs, onOpenProfile, header = null }) {
  return (
    <View style={styles.container}>
      {header}
      <FlatList
        testID="nearby-list"
        accessibilityRole="list"
        data={devs}
        keyExtractor={keyOf}
        renderItem={({ item }) => <NearbyRow dev={item} onOpenProfile={onOpenProfile} />}
        ListEmptyComponent={(
          <Text testID="nearby-list-empty" style={styles.empty}>{NEARBY_MESSAGES.empty}</Text>
        )}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // Over the map, which stays mounted underneath (spec section 9, D1), below the search form and
  // the toggle (Main.js), which it never overlaps: native views can be ordered by zIndex (Fabric),
  // and a list drawn under them would then come before them for screen readers.
  container: {
    position: 'absolute',
    top: 136,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 5,
  },
  content: {
    paddingHorizontal: 20,
    paddingBottom: 20,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFF',
    borderRadius: 8,
    padding: 15,
    marginBottom: 10,
  },
  details: {
    flex: 1,
  },
  name: {
    fontWeight: 'bold',
    fontSize: 16,
    color: '#333',
  },
  techs: {
    marginTop: 5,
    color: '#333',
  },
  bio: {
    color: '#666',
    marginTop: 5,
  },
  profileButton: {
    minWidth: 44,
    minHeight: 44,
    marginLeft: 10,
    paddingHorizontal: 15,
    borderRadius: 22,
    backgroundColor: colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  profileButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
  },
  empty: {
    marginTop: 20,
    fontSize: 16,
    color: '#666',
    textAlign: 'center',
  },
});

export default NearbyList;
