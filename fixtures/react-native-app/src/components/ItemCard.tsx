import React from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { itemsApi, type Item } from '../api/items';

/** Shown on two screens, and makes a backend call of its own. */
export function ItemCard({ item, onPress }: { item: Item; onPress: () => void }) {
  const handleFavourite = () => {
    void itemsApi.favourite(item.id);
  };

  return (
    <View>
      <TouchableOpacity onPress={onPress}>
        <Text>{item.name}</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={handleFavourite}>
        <Text>☆</Text>
      </TouchableOpacity>
    </View>
  );
}
