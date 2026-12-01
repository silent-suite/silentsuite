export default {
  user: {
    findUnique() {
      throw new Error('Fixture exercises the adapter without an upstream database user');
    },
  },
};
