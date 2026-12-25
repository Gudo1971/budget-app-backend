export const synchronizeCategorySequenceSql = `
  LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE;
  SELECT setval(
    pg_get_serial_sequence('categories', 'id'),
    GREATEST((SELECT MAX(id) FROM categories), last_value),
    true
  )
  FROM categories_id_seq
  WHERE (SELECT MAX(id) FROM categories) >= last_value;
`;
