import { redis } from "../../lib/redis";

// Use the same clock for every API process. The conditional write also
// fences a worker paused across a membership deadline.
const read = `
local t = redis.call('TIME')
return {redis.call('GET', KEYS[1]) or '', t[1]*1000 + math.floor(t[2]/1000)}
`;
const commit = `
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
if now >= tonumber(ARGV[3]) or (redis.call('GET', KEYS[1]) or '') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', 300)
return 1
`;

export async function load(key: string) {
  return await redis.eval(read, 1, key) as [string, number];
}

export async function save(key: string, before: string, after: string, deadline: number) {
  return await redis.eval(commit, 1, key, before, after, deadline) === 1;
}
