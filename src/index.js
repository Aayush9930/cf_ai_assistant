// Main Worker Entry Point
import { SessionState } from './durableObjects/sessionState.js';

export { SessionState };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': env.CORS_ORIGIN || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Content-Type': 'application/json',
    };

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // Route handling
      if (url.pathname === '/api/chat' && request.method === 'POST') {
        return handleChat(request, env, corsHeaders);
      }
      
      if (url.pathname === '/api/session' && request.method === 'GET') {
        return handleGetSession(request, env, corsHeaders);
      }
      
      if (url.pathname === '/api/session' && request.method === 'DELETE') {
        return handleClearSession(request, env, corsHeaders);
      }

      if (url.pathname === '/api/ws') {
        return handleWebSocket(request, env);
      }

      if (url.pathname === '/health') {
        return new Response(JSON.stringify({ status: 'healthy' }), { 
          headers: corsHeaders 
        });
      }

      // Serve the frontend HTML directly from the worker
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return serveFrontend();
      }

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: corsHeaders,
      });
    } catch (error) {
      console.error('Worker error:', error);
      return new Response(
        JSON.stringify({ error: 'Internal server error', message: error.message }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

async function handleChat(request, env, headers) {
  const body = await request.json();
  const { message, sessionId } = body;

  if (!message) {
    return new Response(
      JSON.stringify({ error: 'Message is required' }),
      { status: 400, headers }
    );
  }

  // Get or create session ID
  const sid = sessionId || crypto.randomUUID();
  
  // Get Durable Object instance
  const id = env.SESSION_STATE.idFromName(sid);
  const stub = env.SESSION_STATE.get(id);
  
  // Get current state
  const stateResponse = await stub.fetch(new Request('http://do/get-state'));
  const state = await stateResponse.json();
  
  // Prepare context for AI
  const messages = [
    {
      role: 'system',
      content: `You are a helpful personal assistant. You help users with various tasks, answer questions, and maintain context from our conversation. 
      Current user preferences: ${JSON.stringify(state.preferences || {})}
      Active tasks: ${JSON.stringify(state.tasks || [])}
      Be friendly, professional, and concise.`
    },
    ...state.history.slice(-10), // Last 10 messages for context
    { role: 'user', content: message }
  ];

  try {
    // Call AI model
    const response = await env.AI.run(env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages,
      temperature: 0.7,
      max_tokens: 500,
    });

    // Update conversation history
    await stub.fetch(new Request('http://do/add-message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userMessage: { role: 'user', content: message },
        aiMessage: { role: 'assistant', content: response.response }
      })
    }));

    // Check for task-related commands
    const taskResponse = parseTaskCommands(response.response, state.tasks);
    if (taskResponse.updateTasks) {
      await stub.fetch(new Request('http://do/update-tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: taskResponse.tasks })
      }));
    }

    return new Response(
      JSON.stringify({
        response: response.response,
        sessionId: sid,
        tasks: taskResponse.tasks,
        timestamp: new Date().toISOString(),
      }),
      { headers }
    );
  } catch (error) {
    console.error('AI error:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to generate response', details: error.message }),
      { status: 500, headers }
    );
  }
}

async function handleGetSession(request, env, headers) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId');
  
  if (!sessionId) {
    return new Response(
      JSON.stringify({ error: 'Session ID is required' }),
      { status: 400, headers }
    );
  }

  const id = env.SESSION_STATE.idFromName(sessionId);
  const stub = env.SESSION_STATE.get(id);
  const response = await stub.fetch(new Request('http://do/get-state'));
  const state = await response.json();

  return new Response(JSON.stringify(state), { headers });
}

async function handleClearSession(request, env, headers) {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId');
  
  if (!sessionId) {
    return new Response(
      JSON.stringify({ error: 'Session ID is required' }),
      { status: 400, headers }
    );
  }

  const id = env.SESSION_STATE.idFromName(sessionId);
  const stub = env.SESSION_STATE.get(id);
  await stub.fetch(new Request('http://do/clear', { method: 'POST' }));

  return new Response(
    JSON.stringify({ message: 'Session cleared successfully' }),
    { headers }
  );
}

async function handleWebSocket(request, env) {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426 });
  }

  const url = new URL(request.url);
  const sessionId = url.searchParams.get('sessionId') || crypto.randomUUID();
  
  const id = env.SESSION_STATE.idFromName(sessionId);
  const stub = env.SESSION_STATE.get(id);
  
  return stub.fetch(request);
}

function parseTaskCommands(response, currentTasks = []) {
  let tasks = [...currentTasks];
  let updateTasks = false;

  // Simple task parsing - can be enhanced with more sophisticated NLP
  if (response.toLowerCase().includes('add task:') || response.toLowerCase().includes('new task:')) {
    const taskMatch = response.match(/(?:add|new) task:\s*(.+?)(?:\.|$)/i);
    if (taskMatch) {
      tasks.push({
        id: crypto.randomUUID(),
        text: taskMatch[1].trim(),
        completed: false,
        created: new Date().toISOString()
      });
      updateTasks = true;
    }
  }

  if (response.toLowerCase().includes('complete task') || response.toLowerCase().includes('mark task')) {
    const taskNumMatch = response.match(/task (\d+)/i);
    if (taskNumMatch) {
      const taskIndex = parseInt(taskNumMatch[1]) - 1;
      if (tasks[taskIndex]) {
        tasks[taskIndex].completed = true;
        updateTasks = true;
      }
    }
  }

  return { tasks, updateTasks };
}

// Simple function to serve the frontend
function serveFrontend() {
  const html = `<!DOCTYPE html>
<html>
<head>
    <title>AI Assistant</title>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body>
    <div style="text-align: center; padding: 50px;">
        <h1>AI Assistant</h1>
        <p>To use the chat interface, please:</p>
        <ol style="text-align: left; max-width: 400px; margin: 0 auto;">
            <li>Open the frontend/index.html file directly in your browser</li>
            <li>Or deploy to Cloudflare Pages using: npx wrangler pages deploy frontend</li>
        </ol>
        <p style="margin-top: 20px;">API Status: <span style="color: green;">✓ Running</span></p>
    </div>
</body>
</html>`;
  
  return new Response(html, {
    headers: { 'Content-Type': 'text/html' }
  });
}