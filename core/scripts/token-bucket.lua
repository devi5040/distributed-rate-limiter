local existing = redis.call('HMGET', KEYS[1], 'tokens', 'lastRefill')
local capacity = tonumber(ARGV[2])
local cost = tonumber(ARGV[1])
local t = redis.call("TIME")
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
local existingToken = tonumber(existing[1])
local existingLastRefill = tonumber(existing[2])
local refillRate = tonumber(ARGV[3])

local function waitFor(amount)
    if refillRate<=0 then return 0 end
    return math.ceil(amount/refillRate)
end

if not existingToken or not existingLastRefill then
    existingToken = capacity
    existingLastRefill = now
end

if(cost>capacity) then
    return {0, 0, 0}
end

local elapsed = now - existingLastRefill
local newTokens = math.min(capacity, existingToken + elapsed*refillRate )
if newTokens < cost then
    return {0, 0, math.max(1, waitFor(cost-newTokens))}
end

local left = newTokens - cost
redis.call('HSET', KEYS[1], 'tokens',left, 'lastRefill',now)
local ttl = (refillRate > 0) and (math.ceil(capacity / refillRate) + 1) or 3600
redis.call("EXPIRE", KEYS[1], ttl)

return {1, math.floor(left), waitFor(capacity-left)}