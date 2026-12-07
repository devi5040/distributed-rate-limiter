local limit = tonumber(ARGV[1])
local windowSeconds = tonumber(ARGV[2])
local uniqueId = ARGV[3]

local t = redis.call("TIME")
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

redis.call("ZREMRANGEBYSCORE", KEYS[1], 0, now-windowSeconds)

local count = tonumber(redis.call("ZCARD", KEYS[1]))

local function untilOldestExpires()
    local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
    if not oldest[2] then return windowSeconds end
    return math.max(1, math.ceil(tonumber(oldest[2]) + windowSeconds - now))
end

if count>=limit then
    return {0,0, untilOldestExpires()};
end

redis.call("ZADD", KEYS[1],now ,uniqueId)
redis.call("EXPIRE", KEYS[1], windowSeconds)

return {1, limit-count-1, untilOldestExpires()};