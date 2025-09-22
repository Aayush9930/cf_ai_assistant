// Conversation Workflow - simplified version without Workflow API
// Workflows are still experimental, so we'll use a simpler approach

export class ConversationWorkflow {
    constructor(env) {
      this.env = env;
    }
  
    async run(params) {
      const { message, sessionId } = params;
      
      try {
        // Process the message
        const response = await this.processMessage(message, sessionId);
        return response;
      } catch (error) {
        console.error('Workflow error:', error);
        throw error;
      }
    }
  
    async processMessage(message, sessionId) {
      // Get session state
      const id = this.env.SESSION_STATE.idFromName(sessionId);
      const stub = this.env.SESSION_STATE.get(id);
      const stateResponse = await stub.fetch(new Request('http://do/get-state'));
      const sessionState = await stateResponse.json();
  
      // Build system prompt
      const systemPrompt = this.buildSystemPrompt(sessionState);
      
      // Prepare messages for AI
      const messages = [
        { role: 'system', content: systemPrompt },
        ...sessionState.history.slice(-10),
        { role: 'user', content: message }
      ];
  
      // Call AI with retry logic
      let aiResponse;
      let attempts = 0;
      const maxAttempts = 3;
      
      while (attempts < maxAttempts) {
        try {
          const response = await this.env.AI.run(
            this.env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            {
              messages,
              temperature: 0.7,
              max_tokens: 500
            }
          );
          
          if (response && response.response) {
            aiResponse = response.response;
            break;
          }
          
          throw new Error('Invalid AI response');
        } catch (error) {
          attempts++;
          if (attempts >= maxAttempts) {
            throw error;
          }
          // Wait before retry (exponential backoff)
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempts) * 1000));
        }
      }
  
      // Process the response
      const tasks = this.extractTasks(aiResponse, sessionState.tasks);
      const preferences = this.extractPreferences(aiResponse, sessionState.preferences);
      
      // Update session state
      await stub.fetch(new Request('http://do/add-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userMessage: { role: 'user', content: message },
          aiMessage: { role: 'assistant', content: aiResponse }
        })
      }));
      
      if (tasks.updated) {
        await stub.fetch(new Request('http://do/update-tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tasks: tasks.items })
        }));
      }
      
      if (preferences.updated) {
        await stub.fetch(new Request('http://do/update-preferences', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(preferences.items)
        }));
      }
  
      return {
        response: aiResponse,
        tasks: tasks.items,
        preferences: preferences.items,
        metadata: {
          timestamp: new Date().toISOString(),
          modelUsed: this.env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
        }
      };
    }
  
    buildSystemPrompt(sessionState) {
      return `You are a helpful personal assistant with the following context:
      
  User Preferences: ${JSON.stringify(sessionState.preferences || {})}
  Active Tasks: ${sessionState.tasks?.filter(t => !t.completed).map(t => t.text).join(', ') || 'None'}
  Completed Tasks Today: ${sessionState.tasks?.filter(t => {
        if (t.completed && t.completedAt) {
          const today = new Date().toDateString();
          return new Date(t.completedAt).toDateString() === today;
        }
        return false;
      }).length || 0}
  
  You help users with:
  - Managing tasks and reminders
  - Answering questions
  - Providing recommendations
  - General assistance
  
  Be friendly, professional, and concise. If the user mentions a task, help them track it.
  If they ask about their tasks, provide a clear summary.`;
    }
  
    extractTasks(response, currentTasks = []) {
      const tasks = [...currentTasks];
      let updated = false;
  
      // Task addition patterns
      const addPatterns = [
        /(?:add|create|new) task:\s*(.+?)(?:\.|$)/i,
        /remind me to\s+(.+?)(?:\.|$)/i,
        /i need to\s+(.+?)(?:\.|$)/i
      ];
  
      for (const pattern of addPatterns) {
        const match = response.match(pattern);
        if (match) {
          tasks.push({
            id: crypto.randomUUID(),
            text: match[1].trim(),
            completed: false,
            created: new Date().toISOString()
          });
          updated = true;
        }
      }
  
      // Task completion patterns
      if (response.match(/task.+completed?|done|finished/i)) {
        const numberMatch = response.match(/task (\d+)/i);
        if (numberMatch) {
          const index = parseInt(numberMatch[1]) - 1;
          if (tasks[index]) {
            tasks[index].completed = true;
            tasks[index].completedAt = new Date().toISOString();
            updated = true;
          }
        }
      }
  
      return { items: tasks, updated };
    }
  
    extractPreferences(response, currentPreferences = {}) {
      const preferences = { ...currentPreferences };
      let updated = false;
  
      // Extract any mentioned preferences
      const preferencePatterns = [
        { pattern: /prefer(?:s)?\s+(.+?)\s+over\s+(.+)/i, type: 'preference' },
        { pattern: /(?:my|i'm)\s+(.+?)\s+person/i, type: 'personality' },
        { pattern: /call me\s+(.+?)(?:\.|$)/i, type: 'name' }
      ];
  
      for (const { pattern, type } of preferencePatterns) {
        const match = response.match(pattern);
        if (match) {
          preferences[type] = match[1].trim();
          updated = true;
        }
      }
  
      return { items: preferences, updated };
    }
  }