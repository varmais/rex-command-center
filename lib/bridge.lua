-- bridge.lua: pass Rex events to the list, and run the Rex calls it asks for.
--
-- command-center.js runs this script while the list runs:
--
--   rex do -s BLOCK lib/bridge.lua sock=PATH
--
-- The list listens on the Unix socket PATH. A Rex script cannot read its own
-- stdin without stopping its events and timers, so the script runs `nc -U`
-- and talks through it: what nc prints comes from the list, and what the
-- script writes to nc goes to the list. One JSON object on each line.
--
-- The script decides nothing. Where the list goes, and when, is up to the
-- Rex port of the list, where the tests can reach it.

local SOCK = rex.args.sock
local nc
-- Whether the list answered: until then, an nc that ends could not connect.
local connected = false
local errors = ""

local function send(t)
  pcall(function() nc:write(rex.json.encode(t) .. "\n") end)
end

-- Stop, and say why on stdout, where the list reads it.
local function fail(why)
  print(rex.json.encode({ fail = why }))
  rex.stop(1)
end

-- { id, method, params } calls a server method. { id, block, method, params }
-- calls a method of a block of the flavor `block`. Both return nil and an
-- error when they fail.
local function answer(req)
  local ok, result, err = pcall(function()
    if req.block then return rex.block.call(req.block, req.method, req.params or {}) end
    return rex.call(req.method, req.params or {})
  end)
  if not ok then result, err = nil, result end
  if err ~= nil then
    send({ id = req.id, error = tostring(err) })
  else
    send({ id = req.id, result = result })
  end
end

-- What nc prints comes in chunks that can end in the middle of a line.
local buf = ""
local function receive(chunk)
  buf = buf .. chunk
  while true do
    local nl = buf:find("\n", 1, true)
    if not nl then break end
    local ok, msg = pcall(rex.json.decode, buf:sub(1, nl - 1))
    buf = buf:sub(nl + 1)
    if ok and type(msg) == "table" then
      connected = true
      if msg.id ~= nil then answer(msg) end
    end
  end
end

local err
nc, err = rex.exec.start({ "nc", "-U", SOCK }, {
  stdin = true,
  stdout = receive,
  -- Its first line says why it failed.
  stderr = function(chunk) if #errors < 512 then errors = errors .. chunk end end,
})
if not nc then
  fail("cannot run nc: " .. tostring(err))
  return
end

-- nc ends when the list closes the socket, or when it cannot connect: an nc
-- without -U, for example.
rex.every(0.5, function()
  if nc:running() then return end
  if connected then
    rex.stop(0)
  else
    local why = errors:match("[^\n]+")
    fail("nc -U ended without connecting" .. (why and (": " .. why) or ""))
  end
end)

rex.on("active_window_changed", function(ctx, ev)
  send({ type = "active_window_changed", session_id = ctx.session_id, window_id = ev.window_id })
end)

rex.on("session_view_changed", function(ctx)
  send({ type = "session_view_changed", session_id = ctx.session_id })
end)

-- The Program Status or the program of a terminal changed. The list looks at
-- the pane itself, so only the IDs go.
rex.on("terminal.program_status_changed", function(ctx)
  send({ type = "program_status_changed", session_id = ctx.session_id, block_id = ctx.block_id })
end)

rex.on("terminal.process_changed", function(ctx)
  send({ type = "process_changed", session_id = ctx.session_id, block_id = ctx.block_id })
end)
