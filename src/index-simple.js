const sessions = new Map(); // Store sessions in memory
// Dummy SessionState export to satisfy migration requirements
export class SessionState {
    constructor(state, env) {
      this.state = state;
      this.env = env;
    }
    
    async fetch(request) {
      return new Response(JSON.stringify({ message: 'SessionState not used in simple version' }));
    }
  }



export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Content-Type': 'application/json',
    };

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      if (url.pathname === '/api/chat' && request.method === 'POST') {
        const { message, sessionId } = await request.json();
        
        if (!message) {
          return new Response(
            JSON.stringify({ error: 'Message is required' }),
            { status: 400, headers: corsHeaders }
          );
        }

        // Get or create session
        const sid = sessionId || crypto.randomUUID();
        let session = sessions.get(sid) || {
          history: [],
          tasks: [],
          preferences: {}
        };

        // Build messages with history
        const messages = [
          {
            role: 'system',
            content: `You are a helpful AI assistant. Be friendly and concise.
            Current tasks: ${JSON.stringify(session.tasks)}
            User preferences: ${JSON.stringify(session.preferences)}
            Remember the context of our conversation.`
          },
          ...session.history.slice(-10), // Include last 10 messages
          { role: 'user', content: message }
        ];

        try {
          const response = await env.AI.run(
            '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            { messages, temperature: 0.7, max_tokens: 500 }
          );

          // Update session history
          session.history.push({ role: 'user', content: message });
          session.history.push({ role: 'assistant', content: response.response });
          
          // Keep history manageable
          if (session.history.length > 20) {
            session.history = session.history.slice(-20);
          }
          
          // Parse for tasks and preferences
          const taskUpdate = parseTaskCommands(message, response.response, session.tasks);
          if (taskUpdate.updateTasks) {
            session.tasks = taskUpdate.tasks;
          }
          
          // Store updated session
          sessions.set(sid, session);

          return new Response(
            JSON.stringify({
              response: response.response || 'I apologize, but I could not generate a response.',
              sessionId: sid,
              tasks: session.tasks,
              timestamp: new Date().toISOString(),
            }),
            { headers: corsHeaders }
          );
        } catch (aiError) {
          console.error('AI Error:', aiError);
          return new Response(
            JSON.stringify({ 
              error: 'AI service error', 
              details: aiError.message 
            }),
            { status: 500, headers: corsHeaders }
          );
        }
      }

      if (url.pathname === '/api/session' && request.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId');
        const session = sessions.get(sessionId) || { history: [], tasks: [], preferences: {} };
        return new Response(JSON.stringify(session), { headers: corsHeaders });
      }

      if (url.pathname === '/api/session' && request.method === 'DELETE') {
        const sessionId = url.searchParams.get('sessionId');
        sessions.delete(sessionId);
        return new Response(
          JSON.stringify({ message: 'Session cleared' }),
          { headers: corsHeaders }
        );
      }

      if (url.pathname === '/health') {
        return new Response(
          JSON.stringify({ status: 'healthy' }),
          { headers: corsHeaders }
        );
      }

      return new Response(
        JSON.stringify({ error: 'Not found' }),
        { status: 404, headers: corsHeaders }
      );
    } catch (error) {
      console.error('Worker error:', error);
      return new Response(
        JSON.stringify({ 
          error: 'Internal server error', 
          message: error.message 
        }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};

// Parse task commands from messages
function parseTaskCommands(userMessage, aiResponse, currentTasks = []) {
  let tasks = [...currentTasks];
  let updateTasks = false;
  
  const message = userMessage.toLowerCase();
  
  // Check user message for task commands
  if (message.includes('add task:') || message.includes('new task:')) {
    const taskMatch = userMessage.match(/(?:add|new) task:\s*(.+)/i);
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
  
  // Mark task complete
  if (message.includes('complete task') || message.includes('done task')) {
    const taskNumMatch = message.match(/(?:task|#)\s*(\d+)/i);
    if (taskNumMatch) {
      const taskIndex = parseInt(taskNumMatch[1]) - 1;
      if (tasks[taskIndex]) {
        tasks[taskIndex].completed = true;
        tasks[taskIndex].completedAt = new Date().toISOString();
        updateTasks = true;
      }
    }
  }
  
  // Clear completed tasks
  if (message.includes('clear completed') || message.includes('remove completed')) {
    tasks = tasks.filter(t => !t.completed);
    updateTasks = true;
  }

  return { tasks, updateTasks };
}