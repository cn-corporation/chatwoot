import { cacheResponse } from '../APIHelper';

describe('cacheResponse', () => {
  it('stores the response and drops entries that can no longer be served', () => {
    const cache = new Map([
      ['expired', { response: 'a', timestamp: 1000 }],
      ['fresh', { response: 'b', timestamp: 1001 }],
    ]);

    cacheResponse(cache, 'new', 'c', 4000);

    expect([...cache.entries()]).toEqual([
      ['fresh', { response: 'b', timestamp: 1001 }],
      ['new', { response: 'c', timestamp: 4000 }],
    ]);
  });

  it('holds only the last 3 s of responses however many distinct requests are made', () => {
    const cache = new Map();

    Array.from({ length: 100 }).forEach((_, index) => {
      cacheResponse(cache, `cache_bust=${index}`, index, index * 1000);
    });

    expect([...cache.keys()]).toEqual([
      'cache_bust=97',
      'cache_bust=98',
      'cache_bust=99',
    ]);
  });
});
