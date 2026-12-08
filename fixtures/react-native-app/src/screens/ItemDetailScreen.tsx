import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { request } from '../api/client';
import { endpointFor, itemsApi, type Item } from '../api/items';
import { ItemCard } from '../components/ItemCard';

export function ItemDetailScreen({ route }: { route: { params: { id: string } } }) {
  const [item, setItem] = useState<Item | null>(null);

  useEffect(() => {
    void itemsApi.get(route.params.id).then(setItem);
    // The URL comes from a lookup Codedra can't follow: left for gap fill.
    void request(endpointFor('stats'));
  }, [route.params.id]);

  return <View>{item && <ItemCard item={item} onPress={() => undefined} />}</View>;
}
