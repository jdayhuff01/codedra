import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, Text, TouchableOpacity } from 'react-native';
import { itemsApi, type Item } from '@/api/items';
import { ItemCard } from '../components/ItemCard';

export function HomeScreen({ navigation }: { navigation: any }) {
  const [items, setItems] = useState<Item[]>([]);

  const load = useCallback(async () => {
    setItems(await itemsApi.list());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const addItem = async () => {
    await itemsApi.create('New');
    await load();
  };

  return (
    <ScrollView refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
      <TouchableOpacity onPress={addItem}>
        <Text>New item</Text>
      </TouchableOpacity>
      {items.map((item) => (
        <ItemCard key={item.id} item={item} onPress={() => navigation.navigate('ItemDetail', { id: item.id })} />
      ))}
    </ScrollView>
  );
}
