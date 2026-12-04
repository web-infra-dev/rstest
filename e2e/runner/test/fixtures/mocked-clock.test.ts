import { afterAll, it, rs } from '@rstest/core';

afterAll(() => {
  rs.restoreAllMocks();
});

it('changes the wall clock while the case runs', async () => {
  rs.spyOn(Date, 'now').mockReturnValue(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
});
