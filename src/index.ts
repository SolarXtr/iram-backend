import { Hono } from 'hono'
import { cors } from 'hono/cors'
import {
  resolveRewardAuthContext,
  canActorViewApplicationRow,
  sanitizeApplicationRowForPDPA,
  sanitizeUserRowForPDPA,
  isApplicationOwnedByActor,
  isSameDepartmentServer,
  validateAndNormalizeApplicationCreate,
  validateAndNormalizeApplicationUpdate,
  type RewardAuthContext,
} from './rewardSecurityAndStateMachine'

type Bindings = {
  DB: D1Database
  LINE_CHANNEL_ACCESS_TOKEN?: string
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors())

async function getRewardAuth(c: any) {
  return resolveRewardAuthContext(c.env.DB, {
    authorization: c.req.header('Authorization'),
    impersonatedEmail: c.req.header('X-Impersonated-Email'),
    activeRole: c.req.header('X-Active-Role'),
  });
}

async function getOptionalRewardAuthContext(c: any): Promise<RewardAuthContext | null> {
  const res = await getRewardAuth(c);
  return res.authenticated ? res.context : null;
}

app.get('/', (c) => {
  return c.text('iRAM Backend API is running on Cloudflare Workers!')
})

// === REFERENCE DATABASE ENDPOINTS ===

app.get('/api/reference/quartile/:issn', async (c) => {
  try {
    const issn = c.req.param('issn');
    const record = await c.env.DB.prepare(`
      SELECT issn, source, quartile, year
      FROM irJournalQuartile
      WHERE issn = ?
      ORDER BY year DESC
      LIMIT 1
    `).bind(issn).first();

    if (!record) {
      return c.json({ error: 'Not found' }, 404);
    }

    // Tier 1 Cache: Cache at Cloudflare Edge & Browser for 24 Hours
    c.header('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    return c.json(record);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

app.post('/api/reference/journals', async (c) => {
  try {
    const body = await c.req.json();
    if (!Array.isArray(body)) {
      return c.json({ error: 'Body must be an array' }, 400);
    }

    let count = 0;
    for (const j of body) {
      const { issn, source, quartile, year } = j;
      if (!issn || !source) continue;

      const id = `${issn}-${source}`;
      await c.env.DB.prepare(`
        INSERT OR REPLACE INTO irJournalQuartile (id, issn, source, quartile, year, updatedAt)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
      `).bind(id, issn, source, quartile || null, year || null).run();
      count++;
    }

    return c.json({ status: 'inserted', count });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// === PUBLICATIONS ENDPOINTS ===

app.get('/api/publications', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      SELECT p.*, 
             (SELECT json_group_array(json_object('name', a.authorName, 'userId', a.userId, 'isCorresponding', a.isCorresponding, 'isNuAffiliated', a.isNuAffiliated))
              FROM irPublicationAuthor a WHERE a.publicationId = p.id) as authors
      FROM irPublication p 
      ORDER BY p.createdAt DESC
    `).all()

    // Tier 2 Cache: Edge caching for 5 minutes, serve stale up to 10 minutes while revalidating
    c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    return c.json(results)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

async function processSingleImport(db: any, body: any, userRole: string, activeUserId: string, activeUserName: string) {
    const { doi, title, journal, year, coverDate, citations, quartile, quartile_scimago, status, authors, databases } = body

    if (userRole === 'MEMBER') {
      const hasSelf = authors && authors.some((a: any) => 
        (a.userId === activeUserId) || 
        (a.name && a.name.toLowerCase() === activeUserName)
      );
      if (!hasSelf) {
        return { status: 'error', error: 'Unauthorized: You can only import publications that list you as an author' };
      }
    }

    const sourceDbStr = databases ? JSON.stringify(databases) : '["Scopus"]'

    // 1. Duplicate Check
    const existing = await db.prepare('SELECT id, sourceDatabases FROM irPublication WHERE doi = ? OR title = ?').bind(doi || null, title).first()
    
    if (existing) {
      let existingDbs: string[] = []
      try {
        existingDbs = JSON.parse((existing as any).sourceDatabases || '["Scopus"]')
      } catch (e) {}
      
      const newDbs = databases || ["Scopus"]
      const mergedDbs = Array.from(new Set([...existingDbs, ...newDbs]))
      const mergedDbStr = JSON.stringify(mergedDbs)

      await db.prepare('UPDATE irPublication SET year = COALESCE(?, year), coverDate = COALESCE(?, coverDate), citations = COALESCE(?, citations), quartile_scimago = COALESCE(?, quartile_scimago), sourceDatabases = ? WHERE id = ?').bind(year || null, coverDate || null, citations ?? null, quartile_scimago || null, mergedDbStr, existing.id).run()
      
      if (authors && authors.length > 0) {
        await db.prepare('DELETE FROM irPublicationAuthor WHERE publicationId = ?').bind(existing.id).run()
        
        let authorsWithUserId = [];
        for (const auth of authors) {
          const user = await db.prepare('SELECT id FROM irUser WHERE name LIKE ? COLLATE NOCASE').bind(`%${auth.name}%`).first()
          authorsWithUserId.push({
            ...auth,
            userId: user ? (user as any).id : null
          });
        }
        
        let medNuAuthorsBefore = 0;
        let claimingAuthorId: string | null = null;
        for (const auth of authorsWithUserId) {
          const authId = crypto.randomUUID()
          await db.prepare(`
            INSERT INTO irPublicationAuthor (id, publicationId, authorName, userId, authorOrder, isCorresponding, isNuAffiliated)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(authId, existing.id, auth.name, auth.userId, auth.order, auth.isCorresponding ? 1 : 0, auth.isNuAffiliated ?? 1).run()
          
          if (auth.userId) {
            const isFirstAuthor = auth.order === 1;
            const isCorresponding = auth.isCorresponding;
            const isFirstMedNuOnPaper = (medNuAuthorsBefore === 0);

            if (isFirstAuthor || isCorresponding || isFirstMedNuOnPaper) {
              claimingAuthorId = auth.userId;
            }
            medNuAuthorsBefore++;
          }
        }
        
        if (claimingAuthorId) {
          await db.prepare('UPDATE irPublication SET claimingAuthorId = ? WHERE id = ?').bind(claimingAuthorId, existing.id).run()
        }
      }
      
      return { status: 'skipped', id: existing.id, message: 'Publication already exists, updated data if provided' }
    }

    // 2. Identify claimingAuthorId
    let claimingAuthorId: string | null = null;
    let authorsWithUserId = [];

    for (const auth of authors) {
      const cleanAuthName = (auth.name || '').trim();
      const user = await db.prepare(`
        SELECT id FROM irUser 
        WHERE shortNameEn = ? COLLATE NOCASE 
           OR name = ? COLLATE NOCASE
           OR name LIKE ? COLLATE NOCASE
           OR aliasesJson LIKE ?
        LIMIT 1
      `).bind(cleanAuthName, cleanAuthName, `%${cleanAuthName}%`, `%"${cleanAuthName}"%`).first();
      authorsWithUserId.push({
        ...auth,
        userId: user ? (user as any).id : null
      });
    }

    let medNuAuthorsBefore = 0;
    for (const auth of authorsWithUserId) {
      if (auth.userId) {
        const isFirstAuthor = auth.order === 1;
        const isCorresponding = auth.isCorresponding;
        const isFirstMedNuOnPaper = (medNuAuthorsBefore === 0);

        if (isFirstAuthor || isCorresponding || isFirstMedNuOnPaper) {
          claimingAuthorId = auth.userId;
          break; 
        }
        medNuAuthorsBefore++;
      }
    }

    // 3. Insert into irPublication
    const pubId = crypto.randomUUID()
    await db.prepare(`
      INSERT INTO irPublication (id, doi, title, journal, year, coverDate, citations, quartile, quartile_scimago, uniRewardStatus, uniRewardAmount, facultyRewardStatus, facultyRewardAmount, status, projectId, claimingAuthorId, sourceDatabases)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, 'PENDING', 0, ?, NULL, ?, ?)
    `).bind(pubId, doi || null, title, journal || '', year || null, coverDate || null, citations ?? 0, quartile || '', quartile_scimago || 'N/A', status || 'PUBLISHED', claimingAuthorId, sourceDbStr).run()

    // 4. Insert into irPublicationAuthor
    for (const auth of authorsWithUserId) {
      const authId = crypto.randomUUID()
      await db.prepare(`
        INSERT INTO irPublicationAuthor (id, publicationId, authorName, userId, authorOrder, isCorresponding, isNuAffiliated)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(authId, pubId, auth.name, auth.userId, auth.order, auth.isCorresponding ? 1 : 0, auth.isNuAffiliated ?? 1).run()
    }

    return { status: 'inserted', id: pubId, claimingAuthorId }
}

app.post('/api/publications/import', async (c) => {
  try {
    const userRole = c.req.header('X-User-Role') || 'USER';
    const activeUserId = c.req.header('X-User-Id') || '';

    if (userRole !== 'ADMIN' && userRole !== 'MEMBER') {
      return c.json({ error: 'Unauthorized' }, 403);
    }

    let activeUserName = '';
    if (userRole === 'MEMBER') {
      const user = await c.env.DB.prepare('SELECT name FROM irUser WHERE id = ?').bind(activeUserId).first();
      if (!user) {
        return c.json({ error: 'Unauthorized' }, 403);
      }
      activeUserName = (user as any).name.toLowerCase();
    }

    const body = await c.req.json()
    const result = await processSingleImport(c.env.DB, body, userRole, activeUserId, activeUserName);
    
    if (result.error) {
      return c.json({ error: result.error }, 403);
    }
    return c.json(result)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

app.post('/api/publications/bulk-import', async (c) => {
  try {
    const userRole = c.req.header('X-User-Role') || 'USER';
    const activeUserId = c.req.header('X-User-Id') || '';

    if (userRole !== 'ADMIN' && userRole !== 'MEMBER') {
      return c.json({ error: 'Unauthorized' }, 403);
    }

    const items = await c.req.json();
    if (!Array.isArray(items)) {
      return c.json({ error: 'Body must be an array' }, 400);
    }

    let activeUserName = '';
    if (userRole === 'MEMBER') {
      const user = await c.env.DB.prepare('SELECT name FROM irUser WHERE id = ?').bind(activeUserId).first();
      if (!user) {
        return c.json({ error: 'Unauthorized' }, 403);
      }
      activeUserName = (user as any).name.toLowerCase();
    }

    const results = [];
    for (const body of items) {
      try {
        const res = await processSingleImport(c.env.DB, body, userRole, activeUserId, activeUserName);
        results.push(res);
      } catch (err: any) {
        results.push({ status: 'error', error: err.message, title: body.title });
      }
    }
    
    return c.json({ status: 'completed', total: results.length, results })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

app.put('/api/publications/:id', async (c) => {
  try {
    const userRole = c.req.header('X-User-Role') || 'USER';
    const activeUserId = c.req.header('X-User-Id') || '';
    const id = c.req.param('id');

    if (userRole !== 'ADMIN' && userRole !== 'MEMBER') {
      return c.json({ error: 'Unauthorized' }, 403);
    }

    if (userRole === 'MEMBER') {
      const isAuthor = await c.env.DB.prepare(`
        SELECT 1 FROM irPublicationAuthor 
        WHERE publicationId = ? AND userId = ?
      `).bind(id, activeUserId).first();
      if (!isAuthor) {
        return c.json({ error: 'Unauthorized: You can only edit your own publications' }, 403);
      }
    }

    const body = await c.req.json();
    const { title, journal, year, citations, doi, quartile, quartile_scimago, authors } = body;

    const fields = [];
    const bindings = [];

    if (title !== undefined) { fields.push('title = ?'); bindings.push(title); }
    if (journal !== undefined) { fields.push('journal = ?'); bindings.push(journal); }
    if (year !== undefined) { fields.push('year = ?'); bindings.push(parseInt(year) || null); }
    if (citations !== undefined) { fields.push('citations = ?'); bindings.push(parseInt(citations) || 0); }
    if (doi !== undefined) { fields.push('doi = ?'); bindings.push(doi || null); }
    if (quartile !== undefined) { fields.push('quartile = ?'); bindings.push(quartile || 'N/A'); }
    if (quartile_scimago !== undefined) { fields.push('quartile_scimago = ?'); bindings.push(quartile_scimago || 'N/A'); }

    if (fields.length > 0) {
      bindings.push(id);
      await c.env.DB.prepare(`
        UPDATE irPublication 
        SET ${fields.join(', ')} 
        WHERE id = ?
      `).bind(...bindings).run();
    }

    if (authors && Array.isArray(authors)) {
      await c.env.DB.prepare('DELETE FROM irPublicationAuthor WHERE publicationId = ?').bind(id).run();
      
      let medNuAuthorsBefore = 0;
      let claimingAuthorId: string | null = null;

      for (const auth of authors) {
        const authId = crypto.randomUUID();
        let finalUserId = auth.userId || null;
        
        if (!finalUserId && auth.name) {
          const matchedUser = await c.env.DB.prepare('SELECT id FROM irUser WHERE name LIKE ? COLLATE NOCASE').bind(`%${auth.name}%`).first();
          if (matchedUser) {
            finalUserId = (matchedUser as any).id;
          }
        }

        await c.env.DB.prepare(`
          INSERT INTO irPublicationAuthor (id, publicationId, authorName, userId, authorOrder, isCorresponding, isNuAffiliated)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).bind(
          authId, 
          id, 
          auth.name, 
          finalUserId, 
          auth.order || 1, 
          auth.isCorresponding ? 1 : 0, 
          auth.isNuAffiliated ? 1 : 0
        ).run();

        if (finalUserId) {
          const isFirstAuthor = auth.order === 1;
          const isCorresponding = auth.isCorresponding;
          const isFirstMedNuOnPaper = (medNuAuthorsBefore === 0);

          if (isFirstAuthor || isCorresponding || isFirstMedNuOnPaper) {
            claimingAuthorId = finalUserId;
          }
          medNuAuthorsBefore++;
        }
      }

      await c.env.DB.prepare(`
        UPDATE irPublication
        SET claimingAuthorId = ?
        WHERE id = ?
      `).bind(claimingAuthorId, id).run();
    }
    
    return c.json({ status: 'updated', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

// === RESEARCHERS ENDPOINTS ===

app.get('/api/researchers', async (c) => {
  try {
    const { results: researchers } = await c.env.DB.prepare(`
      SELECT 
        u.id, 
        u.name,
        u.shortNameEn,
        u.aliasesJson,
        u.joinDate,
        u.resignDate,
        COALESCE(u.department, p.department, 'Faculty of Medicine') as department,
        COALESCE(p.status, 'Active') as status,
        COALESCE(u.orcid, p.orcid) as orcid,
        COALESCE(u.scopusAuthorId, p.scopusAuthorId) as author_id,
        COALESCE(u.wosResearcherId, p.wosResearcherId) as wosResearcherId,
        (SELECT COUNT(DISTINCT pa.publicationId) FROM irPublicationAuthor pa WHERE pa.userId = u.id) as publications_count,
        (SELECT COUNT(rp.id) FROM irResearchProject rp WHERE rp.leaderId = u.id) as projects_count
      FROM irUser u
      LEFT JOIN irResearcherProfile p ON u.id = p.userId
      WHERE u.role = 'RESEARCHER'
      ORDER BY u.name ASC
    `).all()
    
    // Tier 2 Cache: Edge caching for 5 minutes, serve stale up to 10 minutes while revalidating
    c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    return c.json(researchers)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

app.post('/api/auth/login', async (c) => {
  try {
    const body = await c.req.json();
    const { email } = body;
    
    if (!email) {
      return c.json({ error: 'Email is required' }, 400);
    }

    // Admin Simulation
    if (email.toLowerCase() === 'admin@nu.ac.th' || email.toLowerCase() === 'admin') {
      return c.json({
        user: {
          id: 'admin-id-1234',
          name: 'iRAM Administrator',
          email: 'admin@nu.ac.th',
          role: 'ADMIN'
        }
      });
    }

    // Try finding the researcher in irUser table
    const user = await c.env.DB.prepare('SELECT id, name, email FROM irUser WHERE email = ? COLLATE NOCASE').bind(email).first();
    if (user) {
      return c.json({
        user: {
          id: (user as any).id,
          name: (user as any).name,
          email: (user as any).email,
          role: 'MEMBER'
        }
      });
    }

    // Default User / Guest
    return c.json({
      user: {
        id: 'guest-id-' + Math.random().toString(36).substr(2, 9),
        name: email.split('@')[0],
        email: email,
        role: 'USER'
      }
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

app.post('/api/researchers', async (c) => {
  try {
    const userRole = c.req.header('X-User-Role') || 'USER';
    if (userRole !== 'ADMIN') {
      return c.json({ error: 'Unauthorized: Admin access required' }, 403);
    }

    const body = await c.req.json();
    const { name, author_id, orcid, department, joinDate, resignDate, status } = body;

    const userId = crypto.randomUUID();
    
    // Split name into first/last name
    const parts = name.trim().split(/\s+/);
    const firstName = parts[0] || '';
    const lastName = parts.slice(1).join(' ') || '';
    const email = `${firstName.toLowerCase()}.${lastName.toLowerCase().replace(/\s+/g, '') || 'researcher'}@nu.ac.th`;

    // Insert into irUser
    await c.env.DB.prepare(`
      INSERT INTO irUser (id, name, email, firstName, lastName, role, joinDate, resignDate)
      VALUES (?, ?, ?, ?, ?, 'RESEARCHER', ?, ?)
    `).bind(userId, name, email, firstName, lastName, joinDate || null, resignDate || null).run();

    // Insert into irResearcherProfile
    await c.env.DB.prepare(`
      INSERT INTO irResearcherProfile (id, userId, department, status, orcid, scopusAuthorId)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(crypto.randomUUID(), userId, department || 'Faculty of Medicine', status || 'Active', orcid || null, author_id || null).run();

    return c.json({ status: 'inserted', id: userId });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

app.put('/api/researchers/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const userRole = c.req.header('X-User-Role') || 'USER';
    
    if (userRole !== 'ADMIN') {
      return c.json({ error: 'Unauthorized: Admin access required' }, 403);
    }

    const body = await c.req.json();
    const { name, author_id, orcid, department, joinDate, resignDate, status } = body;
    
    // --- Update irUser fields ---
    const userUpdates: string[] = [];
    const userBindings: any[] = [];

    if (name !== undefined) { userUpdates.push('name = ?'); userBindings.push(name); }
    if (joinDate !== undefined) { userUpdates.push('joinDate = ?'); userBindings.push(joinDate || null); }
    if (resignDate !== undefined) { userUpdates.push('resignDate = ?'); userBindings.push(resignDate || null); }
    if (department !== undefined) { userUpdates.push('department = ?'); userBindings.push(department || null); }
    if (orcid !== undefined) { userUpdates.push('orcid = ?'); userBindings.push(orcid || null); }
    if (author_id !== undefined) { userUpdates.push('scopusAuthorId = ?'); userBindings.push(author_id || null); }

    if (userUpdates.length > 0) {
      userBindings.push(id);
      await c.env.DB.prepare(`
        UPDATE irUser 
        SET ${userUpdates.join(', ')}
        WHERE id = ?
      `).bind(...userBindings).run();
    }

    // --- Update irResearcherProfile fields (for backwards compatibility) ---
    const profileUpdates: string[] = [];
    const profileBindings: any[] = [];

    if (orcid !== undefined) { profileUpdates.push('orcid = ?'); profileBindings.push(orcid || null); }
    if (author_id !== undefined) { profileUpdates.push('scopusAuthorId = ?'); profileBindings.push(author_id || null); }
    if (department !== undefined) { profileUpdates.push('department = ?'); profileBindings.push(department || null); }
    if (status !== undefined) { profileUpdates.push('status = ?'); profileBindings.push(status || 'Active'); }

    if (profileUpdates.length > 0) {
      profileBindings.push(id);
      await c.env.DB.prepare(`
        UPDATE irResearcherProfile 
        SET ${profileUpdates.join(', ')}
        WHERE userId = ?
      `).bind(...profileBindings).run();
    }
    
    return c.json({ status: 'updated', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

// === DELETE ENDPOINTS ===

app.delete('/api/publications/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const userRole = c.req.header('X-User-Role') || 'USER';

    if (userRole !== 'ADMIN') {
      return c.json({ error: 'Unauthorized: Admin access required' }, 403);
    }

    // Soft delete: mark as deleted without removing from DB to preserve referential integrity
    await c.env.DB.prepare(`
      UPDATE irPublication SET isDeleted = 1 WHERE id = ?
    `).bind(id).run();

    return c.json({ status: 'deleted', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

app.delete('/api/researchers/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const userRole = c.req.header('X-User-Role') || 'USER';

    if (userRole !== 'ADMIN') {
      return c.json({ error: 'Unauthorized: Admin access required' }, 403);
    }

    // Soft delete: mark user as deleted without removing from DB
    await c.env.DB.prepare(`
      UPDATE irUser SET isDeleted = 1 WHERE id = ?
    `).bind(id).run();

    return c.json({ status: 'deleted', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
})

// === PROJECTS ENDPOINTS ===

app.get('/api/projects', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      SELECT p.id, p.title, p.status, p.startDate, p.endDate, p.department, p.budgetInitial, p.budgetSpent,
             u.name as piName, u.name as leaderName 
      FROM irResearchProject p 
      LEFT JOIN irUser u ON p.leaderId = u.id
      ORDER BY p.createdAt DESC
    `).all();
    // Tier 2 Cache: Edge caching for 5 minutes, serve stale up to 10 minutes while revalidating
    c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    return c.json(results);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// === FUNDING ENDPOINTS ===

app.get('/api/funding', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      SELECT p.id, p.title as projectTitle, p.status, 
             p.budgetInitial as amount, p.budgetSpent,
             u.name as piName
      FROM irResearchProject p 
      LEFT JOIN irUser u ON p.leaderId = u.id
      WHERE p.budgetInitial > 0
      ORDER BY p.createdAt DESC
    `).all();
    c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    return c.json(results);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// === CONFERENCES ENDPOINTS ===

app.get('/api/conferences', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      SELECT c.id, c.title, c.conference, c.type, c.status,
             u.name as presenterName 
      FROM irPresentation c 
      LEFT JOIN irUser u ON c.presenterId = u.id
      ORDER BY c.createdAt DESC
    `).all();
    c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    return c.json(results);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// === ANALYTICS ENDPOINTS ===

app.post('/api/analytics/view', async (c) => {
  try {
    const body = await c.req.json();
    const { domain, path, sessionId, userAgent, resolution, language, referrer, deviceType: clientDeviceType } = body;
    
    if (!domain || !path || !sessionId) {
      return c.json({ error: 'Missing required fields' }, 400);
    }
    
    const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
    const country = c.req.header('cf-ipcountry') || 'unknown';

    // Parse device type if not provided explicitly by frontend
    let deviceType = clientDeviceType || 'Desktop';
    if (!clientDeviceType && userAgent) {
        const ua = userAgent.toLowerCase();
        if (/(tablet|ipad|playbook|silk)|(android(?!.*mobi))/i.test(ua)) {
            deviceType = 'Tablet';
        } else if (/Mobile|iP(hone|od)|Android|BlackBerry|IEMobile|Kindle|Silk-Accelerated|(hpw|web)OS|Opera M(obi|ini)/.test(ua)) {
            deviceType = 'Mobile';
        }
    }

    // Check if same session visited same path in last 30 minutes
    const recentView = await c.env.DB.prepare(`
      SELECT id FROM irPageViews 
      WHERE sessionId = ? AND domain = ? AND path = ? 
      AND timestamp >= datetime('now', '-30 minutes')
    `).bind(sessionId, domain, path).first();

    if (recentView) {
      return c.json({ status: 'skipped', message: 'Already recorded recently for this session' });
    }

    const viewId = crypto.randomUUID();
    await c.env.DB.prepare(`
      INSERT INTO irPageViews (id, domain, path, sessionId, userAgent, ipAddress, country, deviceType, resolution, language, referrer)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      viewId, 
      domain, 
      path, 
      sessionId, 
      userAgent || null,
      ipAddress,
      country,
      deviceType,
      resolution || null,
      language || null,
      referrer || null
    ).run();

    return c.json({ status: 'recorded', id: viewId });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

app.get('/api/analytics/summary', async (c) => {
  try {
    // Return aggregate counts (total, today, this month) grouped by domain and path
    const { results } = await c.env.DB.prepare(`
      SELECT domain, path, 
             COUNT(id) as totalViews,
             SUM(CASE WHEN date(timestamp) = date('now') THEN 1 ELSE 0 END) as viewsToday,
             SUM(CASE WHEN strftime('%Y-%m', timestamp) = strftime('%Y-%m', 'now') THEN 1 ELSE 0 END) as viewsThisMonth
      FROM irPageViews
      GROUP BY domain, path
      ORDER BY totalViews DESC
    `).all();
    
    return c.json(results);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

  app.get('/api/analytics/dashboard', async (c) => {
    try {
      const db = c.env.DB;
      
      const deviceStats = await db.prepare(`SELECT deviceType as label, COUNT(id) as count FROM irPageViews GROUP BY deviceType ORDER BY count DESC`).all();
      const countryStats = await db.prepare(`SELECT country as label, COUNT(id) as count FROM irPageViews GROUP BY country ORDER BY count DESC LIMIT 10`).all();
      const resolutionStats = await db.prepare(`SELECT resolution as label, COUNT(id) as count FROM irPageViews WHERE resolution IS NOT NULL GROUP BY resolution ORDER BY count DESC LIMIT 10`).all();
      const referrerStats = await db.prepare(`SELECT referrer as label, COUNT(id) as count FROM irPageViews WHERE referrer IS NOT NULL AND referrer != '' GROUP BY referrer ORDER BY count DESC LIMIT 10`).all();
      const trendStats = await db.prepare(`SELECT date(timestamp) as date, COUNT(id) as count FROM irPageViews WHERE timestamp >= datetime('now', '-30 days') GROUP BY date(timestamp) ORDER BY date(timestamp) ASC`).all();

      return c.json({
        devices: deviceStats.results,
        countries: countryStats.results,
        resolutions: resolutionStats.results,
        referrers: referrerStats.results,
        trend: trendStats.results
      });
    } catch (e: any) {
      return c.json({ error: e.message }, 500);
    }
  });

// === FUNDING STATUS ENDPOINT ===
app.get('/api/funding-status', async (c) => {
    try {
      const { results } = await c.env.DB.prepare(`
        SELECT p.id, p.title as name, 
               COALESCE(u.name, p.leaderId) as researcher, 
               p.status, 
               p.updatedAt as date
        FROM irResearchProject p
        LEFT JOIN irUser u ON p.leaderId = u.id
        ORDER BY p.updatedAt DESC
      `).all();
      c.header('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
      return c.json(results);
    } catch (e: any) {
      return c.json({ error: e.message }, 500);
    }
  });

// === REWARD APPLICATIONS ENDPOINTS (Med NU Research Reward System) ===

let rewardSchemaInitialized = false;

async function ensureRewardSchemaAndIndexes(db: D1Database) {
  if (rewardSchemaInitialized) return;
  await db.prepare('ALTER TABLE irRewardApplication ADD COLUMN applicantUserId TEXT').run().catch(() => {});
  await db.prepare('ALTER TABLE irRewardApplication ADD COLUMN within24Months INTEGER').run().catch(() => {});
  await db.prepare('ALTER TABLE irRewardApplication ADD COLUMN notForGraduation INTEGER').run().catch(() => {});
  await db.prepare('ALTER TABLE irRewardApplication ADD COLUMN medNuAffiliationDeclared INTEGER').run().catch(() => {});
  await db.prepare('ALTER TABLE irRewardApplication ADD COLUMN notPreviouslyClaimed INTEGER').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_app_fy_status ON irRewardApplication (fiscalYear, status)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_app_email ON irRewardApplication (email)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_app_user_id ON irRewardApplication (applicantUserId)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_app_tracking ON irRewardApplication (trackingNo)').run().catch(() => {});

  // Dedicated Attachment & Transfer Slip Blob Table (avoids bloating main irRewardApplication rows)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS irRewardAttachmentBlob (
      id TEXT PRIMARY KEY,
      applicationId TEXT NOT NULL,
      category TEXT DEFAULT 'general',
      fileName TEXT NOT NULL,
      mimeType TEXT NOT NULL,
      sizeBytes INTEGER NOT NULL,
      dataBase64 TEXT NOT NULL,
      uploadedBy TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_blob_app ON irRewardAttachmentBlob (applicationId)').run().catch(() => {});

  // Auto-backfill applicantUserId for existing applications with matching email in irUser
  await db.prepare(`
    UPDATE irRewardApplication
    SET applicantUserId = (
      SELECT u.id FROM irUser u
      WHERE LOWER(TRIM(u.email)) = LOWER(TRIM(irRewardApplication.email))
        AND (u.isDeleted = 0 OR u.isDeleted IS NULL)
      LIMIT 1
    )
    WHERE applicantUserId IS NULL AND email IS NOT NULL AND TRIM(email) != ''
  `).run().catch(() => {});

  // Backfill qualification flags = 1 ONLY for already-submitted historical records (preserve NULL/0 on drafts!)
  await db.prepare(`
    UPDATE irRewardApplication
    SET within24Months = COALESCE(within24Months, 1),
        notForGraduation = COALESCE(notForGraduation, 1),
        medNuAffiliationDeclared = COALESCE(medNuAffiliationDeclared, 1),
        notPreviouslyClaimed = COALESCE(notPreviouslyClaimed, 1)
    WHERE status != 'draft' AND status != 'trash' AND within24Months IS NULL
  `).run().catch(() => {});

  rewardSchemaInitialized = true;
}

async function resolveUserIdByEmailOrName(db: D1Database, email?: string, name?: string): Promise<string | null> {
  if (email && email.trim()) {
    const byEmail: any = await db.prepare(
      `SELECT id FROM irUser WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) AND (isDeleted = 0 OR isDeleted IS NULL) LIMIT 1`
    ).bind(email.trim()).first();
    if (byEmail?.id) return String(byEmail.id);
  }
  if (name && name.trim()) {
    const cleanName = name.trim();
    const byName: any = await db.prepare(
      `SELECT id FROM irUser
       WHERE (LOWER(TRIM(name)) = LOWER(TRIM(?)) OR LOWER(TRIM(shortNameEn)) = LOWER(TRIM(?)))
         AND (isDeleted = 0 OR isDeleted IS NULL)
       LIMIT 1`
    ).bind(cleanName, cleanName).first();
    if (byName?.id) return String(byName.id);
  }
  return null;
}

// 1. Duplicate & Previous Claim Check Endpoint (Authenticated @nu.ac.th users only)
app.get('/api/rewards/check-duplicate', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }

    const doi = (c.req.query('doi') || '').trim();
    const title = (c.req.query('title') || '').trim();

    if (!doi && !title) {
      return c.json({ isDuplicate: false, message: 'No DOI or title provided' });
    }

    // A. Check in irRewardApplication (Pending, Approved, or Paid claims)
    let rewardMatch: any = null;
    if (doi) {
      rewardMatch = await c.env.DB.prepare(`
        SELECT id, trackingNo, applicantName, authorRole, status, requestType, totalClaimedAmount, createdAt
        FROM irRewardApplication
        WHERE (LOWER(TRIM(doi)) = LOWER(TRIM(?))) AND status != 'rejected'
        ORDER BY createdAt DESC
        LIMIT 1
      `).bind(doi).first();
    }

    if (!rewardMatch && title && title.length >= 10) {
      rewardMatch = await c.env.DB.prepare(`
        SELECT id, trackingNo, applicantName, authorRole, status, requestType, totalClaimedAmount, createdAt
        FROM irRewardApplication
        WHERE (LOWER(TRIM(articleTitle)) = LOWER(TRIM(?)) OR articleTitle LIKE ?) AND status != 'rejected'
        ORDER BY createdAt DESC
        LIMIT 1
      `).bind(title, `%${title}%`).first();
    }

    if (rewardMatch) {
      return c.json({
        isDuplicate: true,
        source: 'reward_application',
        match: rewardMatch,
        message: `บทความนี้เคยมีการยื่นขอรับเงินรางวัล/ค่าตีพิมพ์แล้วในคำขอเลขที่ ${rewardMatch.trackingNo} โดย ${rewardMatch.applicantName} (สถานะ: ${rewardMatch.status}) ตามหลักเกณฑ์ประกาศฯ 1 บทความสามารถยื่นขอรับการสนับสนุนได้เพียงครั้งเดียวในคราวเดียวกัน`
      });
    }

    // B. Check in irPublication (Faculty Historical Publications - PAID / APPROVED)
    let pubMatch: any = null;
    if (doi) {
      pubMatch = await c.env.DB.prepare(`
        SELECT id, title, doi, facultyRewardStatus, facultyRewardAmount, uniRewardStatus, uniRewardAmount
        FROM irPublication
        WHERE (LOWER(TRIM(doi)) = LOWER(TRIM(?)))
        LIMIT 1
      `).bind(doi).first();
    }

    if (!pubMatch && title && title.length >= 10) {
      pubMatch = await c.env.DB.prepare(`
        SELECT id, title, doi, facultyRewardStatus, facultyRewardAmount, uniRewardStatus, uniRewardAmount
        FROM irPublication
        WHERE (LOWER(TRIM(title)) = LOWER(TRIM(?)))
        LIMIT 1
      `).bind(title).first();
    }

    if (pubMatch && (pubMatch.facultyRewardStatus === 'APPROVED' || pubMatch.facultyRewardStatus === 'PAID' || pubMatch.facultyRewardAmount > 0)) {
      return c.json({
        isDuplicate: true,
        source: 'publication_history',
        match: pubMatch,
        message: `บทความนี้มีประวัติการเบิกจ่ายเงินรางวัลของคณะแพทยศาสตร์แล้ว (ยอดเงินรางวัล: ${(pubMatch.facultyRewardAmount || 0).toLocaleString()} บาท) จึงไม่สามารถยื่นขอรับเงินรางวัลซ้ำซ้อนได้อีก`
      });
    }

    return c.json({
      isDuplicate: false,
      message: 'ผ่านการตรวจสอบ: บทความนี้ยังไม่เคยมีประวัติการขอรับเงินรางวัลหรือค่าตีพิมพ์ในระบบ'
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

const DEFAULT_FACULTY_ANNUAL_BUDGET = 5_000_000;
const FACULTY_ANNUAL_BUDGET_BY_YEAR: Record<number, number> = {
  2570: 5_000_000,
  2569: 5_000_000,
  2568: 5_000_000,
};

function getCurrentThaiFiscalYearServer(now: Date = new Date()): number {
  const bkkTime = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const year = bkkTime.getUTCFullYear();
  const month = bkkTime.getUTCMonth() + 1;
  return month >= 10 ? year + 544 : year + 543;
}

function resolveAppFiscalYearServer(row: any, fallbackFy: number): number {
  const explicit = Number(row?.fiscalYear);
  if (Number.isFinite(explicit) && explicit > 2500) return explicit;
  const track = String(row?.trackingNo || '');
  const m = track.match(/^AWP(\d{2})-/i);
  if (m) return 2500 + parseInt(m[1], 10);
  const dateStr = String(row?.createdAt || row?.publishedDate || '');
  if (dateStr) {
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      const y = d.getFullYear();
      const mo = d.getMonth() + 1;
      if (y >= 2020 && y <= 2035) return mo >= 10 ? y + 544 : y + 543;
    }
  }
  return fallbackFy;
}

function buildPublicBucketSummary(rows: any[], allocatedBudget: number) {
  let totalApplications = 0;
  let totalRequestedAmount = 0;
  let paidAmount = 0;
  let paidCount = 0;
  let approvedPendingAmount = 0;
  let approvedPendingCount = 0;
  let underReviewAmount = 0;
  let underReviewCount = 0;
  let pendingAmount = 0;
  let pendingCount = 0;
  let rewardAmount = 0;
  let pageChargeAmount = 0;

  const quartileCounts: Record<string, number> = {
    Q1_Tier1: 0,
    Q1: 0,
    Q2: 0,
    Q3: 0,
    Q4: 0,
    TCI_1: 0,
    TCI_2: 0,
  };

  for (const a of rows) {
    totalApplications++;
    const tot = Number(a.totalClaimedAmount) || 0;
    const actualPaid = Number(a.actualPaidAmount) || 0;
    const rew = Number(a.claimedRewardAmount) || 0;
    const page =
      a.approvedPageChargeAmount !== null && a.approvedPageChargeAmount !== undefined
        ? Number(a.approvedPageChargeAmount) || 0
        : Number(a.claimedPageChargeAmount) || 0;
    const step = Number(a.currentStep) || 1;
    const status = String(a.status || 'submitted');
    const isPaid = a.paymentStatus === 'transferred' || status === 'paid' || status === 'closed' || step >= 18;
    const isApprovedPending =
      !isPaid && (status === 'dean_approved' || status === 'finance_processing' || step >= 7);

    totalRequestedAmount += tot;
    rewardAmount += rew;
    pageChargeAmount += page;

    if (isPaid) {
      paidCount++;
      paidAmount += actualPaid > 0 ? actualPaid : tot;
    } else if (isApprovedPending) {
      approvedPendingCount++;
      approvedPendingAmount += tot;
      pendingCount++;
      pendingAmount += tot;
    } else {
      underReviewCount++;
      underReviewAmount += tot;
      pendingCount++;
      pendingAmount += tot;
    }

    const rawQ = String(a.quartile || '');
    const isTop10 = Boolean(a.isTier1Top10);
    if (rawQ === 'Q1_Tier1' || (rawQ === 'Q1' && isTop10)) {
      quartileCounts.Q1_Tier1++;
    } else if (rawQ && quartileCounts[rawQ] !== undefined) {
      quartileCounts[rawQ]++;
    }
  }

  const committedAmount = paidAmount + approvedPendingAmount;
  const committedCount = paidCount + approvedPendingCount;
  const remainingBudget = allocatedBudget - committedAmount;
  const projectedRemainingBudget = allocatedBudget - (committedAmount + underReviewAmount);

  return {
    allocatedBudget,
    totalApplications,
    totalRequestedAmount,
    committedAmount,
    committedCount,
    paidAmount,
    paidCount,
    approvedPendingAmount,
    approvedPendingCount,
    underReviewAmount,
    underReviewCount,
    pendingAmount,
    pendingCount,
    remainingBudget,
    projectedRemainingBudget,
    rewardAmount,
    pageChargeAmount,
    quartileCounts,
  };
}

// 1.1 Public Aggregate Summary (For Dashboard & Guest overview without leaking PII)
app.get('/api/rewards/public-summary', async (c) => {
  try {
    const currentFy = getCurrentThaiFiscalYearServer();
    const requestedFyParam = c.req.query('fiscalYear');
    const { results } = await c.env.DB.prepare(`
      SELECT 
        trackingNo,
        fiscalYear,
        status,
        currentStep,
        paymentStatus,
        totalClaimedAmount,
        actualPaidAmount,
        claimedRewardAmount,
        claimedPageChargeAmount,
        approvedPageChargeAmount,
        quartile,
        isTier1Top10,
        createdAt,
        publishedDate
      FROM irRewardApplication
      WHERE status NOT IN ('draft', 'trash', 'rejected')
    `).all();

    const apps = (results || []) as any[];
    const groupedByYear = new Map<number, any[]>();
    groupedByYear.set(currentFy, []);
    groupedByYear.set(currentFy - 1, []);

    for (const row of apps) {
      const fy = resolveAppFiscalYearServer(row, currentFy);
      if (!groupedByYear.has(fy)) groupedByYear.set(fy, []);
      groupedByYear.get(fy)!.push(row);
    }

    const availableYears = Array.from(groupedByYear.keys()).sort((a, b) => b - a);
    const byFiscalYear: Record<string, ReturnType<typeof buildPublicBucketSummary>> = {};
    let totalMultiYearAllocated = 0;

    for (const fy of availableYears) {
      const fyBudget = FACULTY_ANNUAL_BUDGET_BY_YEAR[fy] ?? DEFAULT_FACULTY_ANNUAL_BUDGET;
      const rowsForFy = groupedByYear.get(fy) || [];
      if (rowsForFy.length > 0 || fy === currentFy) {
        totalMultiYearAllocated += fyBudget;
      }
      byFiscalYear[String(fy)] = buildPublicBucketSummary(rowsForFy, fyBudget);
    }
    byFiscalYear.all = buildPublicBucketSummary(
      apps,
      totalMultiYearAllocated || DEFAULT_FACULTY_ANNUAL_BUDGET
    );

    const targetKey =
      requestedFyParam && byFiscalYear[requestedFyParam]
        ? requestedFyParam
        : String(currentFy);
    const primarySummary = byFiscalYear[targetKey] || byFiscalYear.all;

    const payload = {
      ...primarySummary,
      fiscalYear: targetKey === 'all' ? 'all' : Number(targetKey),
      availableFiscalYears: availableYears,
      byFiscalYear,
    };

    c.header('Cache-Control', 'public, max-age=60, s-maxage=60');
    return c.json(payload);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 2. Get All Reward Applications (RBAC Row-Scoped & PDPA Filtered)
app.get('/api/rewards', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;
    await ensureRewardSchemaAndIndexes(c.env.DB);

    const fiscalYear = c.req.query('fiscalYear');
    let query = `SELECT * FROM irRewardApplication`;
    const params: any[] = [];
    const conditions: string[] = [];

    if (fiscalYear) {
      conditions.push(`fiscalYear = ?`);
      params.push(Number(fiscalYear));
    }

    // Strict SQL-level isolation for researcher role
    if (ctx.effectiveRole === 'researcher') {
      conditions.push(`(LOWER(TRIM(email)) = ? OR (TRIM(COALESCE(email, '')) = '' AND LOWER(TRIM(applicantName)) = ?))`);
      params.push(ctx.effectiveUser.email, ctx.effectiveUser.name.trim().toLowerCase());
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }
    query += ` ORDER BY createdAt DESC`;

    const stmt = c.env.DB.prepare(query);
    const { results } = params.length > 0 ? await stmt.bind(...params).all() : await stmt.all();

    // Parse JSON fields, apply RBAC row filter & PDPA PII masking
    const parsed = (results || [])
      .map((row: any) => {
        const isDraftOrTrash = row.status === 'draft' || row.status === 'trash';
        return {
          ...row,
          database: row.database || row.databaseName || 'Scopus',
          databaseName: row.databaseName || row.database || 'Scopus',
          pdpaConsentAccepted: Boolean(row.pdpaConsentAccepted),
          within24Months: row.within24Months !== null && row.within24Months !== undefined ? Boolean(row.within24Months) : !isDraftOrTrash,
          notForGraduation: row.notForGraduation !== null && row.notForGraduation !== undefined ? Boolean(row.notForGraduation) : !isDraftOrTrash,
          medNuAffiliationDeclared: row.medNuAffiliationDeclared !== null && row.medNuAffiliationDeclared !== undefined ? Boolean(row.medNuAffiliationDeclared) : !isDraftOrTrash,
          notPreviouslyClaimed: row.notPreviouslyClaimed !== null && row.notPreviouslyClaimed !== undefined ? Boolean(row.notPreviouslyClaimed) : !isDraftOrTrash,
          isTier1Top10: Boolean(row.isTier1Top10),
          isOnlineReviewComplete: Boolean(row.isOnlineReviewComplete),
          timeline: row.timelineJson ? JSON.parse(row.timelineJson) : [],
          attachments: row.attachmentsJson ? JSON.parse(row.attachmentsJson) : []
        };
      })
      .filter((row: any) => canActorViewApplicationRow(ctx, row))
      .map((row: any) => sanitizeApplicationRowForPDPA(ctx, row));

    // Tier 3 Cache: Real-time with no-cache, must-revalidate
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    return c.json(parsed);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 3. Create or Upsert Reward Application (RBAC + Server-Side State Machine)
app.post('/api/rewards', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;

    const rawBody = await c.req.json();
    await ensureRewardSchemaAndIndexes(c.env.DB);
    const validation = validateAndNormalizeApplicationCreate(ctx, rawBody);
    if (!validation.ok) {
      return c.json({ error: validation.error }, validation.status);
    }
    const body = validation.normalized;
    const resolvedApplicantUserId =
      body.applicantUserId || (await resolveUserIdByEmailOrName(c.env.DB, body.email, body.applicantName));
    let {
      id = `app-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      trackingNo,
      fiscalYear = 2570,
      applicantName,
      academicPosition = '',
      department = '',
      phone = '',
      email = '',
      pdpaConsentAccepted = 0,
      pdpaConsentDate = '',
      within24Months = 0,
      notForGraduation = 0,
      medNuAffiliationDeclared = 0,
      notPreviouslyClaimed = 0,
      requestType = 'both',
      articleTitle,
      journalName = '',
      journalScope = 'international',
      database,
      databaseName,
      quartile = 'Q1',
      isTier1Top10 = 0,
      authorRole = 'first_author',
      articleType = 'research_article',
      issn = '',
      doi = '',
      volumeIssue = '',
      publishedDate = new Date().toISOString().split('T')[0],
      claimedRewardAmount = 0,
      claimedPageChargeAmount = 0,
      approvedPageChargeAmount = 0,
      totalClaimedAmount = 0,
      currentStep = 1,
      status = 'submitted',
      timeline = [],
      attachments = [],
      isOnlineReviewComplete = 0,
      deptCode = '',
      docRunningNo = '',
      officialDocDate = '',
      disbursementDocRunningNo = '',
      disbursementOfficialDocDate = '',
      disbursementInternalDocNo = '',
      databaseYear = '2025',
      vol = '',
      no = '',
      publishMonth = '',
      publishYear = '',
      pages = ''
    } = body;

    const resolvedDatabase = databaseName || database || 'Scopus';

    // If trackingNo is empty, 'DRAFT', or starts with 'DRAFT', ensure unique trackingNo so D1 unique constraint never fails
    let resolvedTrackingNo = trackingNo;
    if (!resolvedTrackingNo || resolvedTrackingNo === 'DRAFT' || resolvedTrackingNo.startsWith('DRAFT')) {
      if (status === 'draft') {
        resolvedTrackingNo = (!resolvedTrackingNo || resolvedTrackingNo === 'DRAFT')
          ? `DRAFT-${fiscalYear}-${id.slice(-6).toUpperCase()}`
          : resolvedTrackingNo;
      } else {
        // Submitted application must have a valid sequential trackingNo
        resolvedTrackingNo = resolvedTrackingNo && !resolvedTrackingNo.startsWith('DRAFT')
          ? resolvedTrackingNo
          : `AWP${String(fiscalYear).slice(-2)}-${Date.now().toString().slice(-4)}`;
      }
    }

    if (!applicantName || !articleTitle) {
      return c.json({ error: 'Missing required fields: applicantName, articleTitle' }, 400);
    }

    // Double-check duplicate before insert (excluding current id)
    if (doi && doi.trim()) {
      const existing = await c.env.DB.prepare(`
        SELECT id, trackingNo FROM irRewardApplication 
        WHERE LOWER(TRIM(doi)) = LOWER(TRIM(?)) AND status != 'rejected' AND id != ?
      `).bind(doi.trim(), id).first();
      if (existing) {
        return c.json({ error: `บทความที่มี DOI นี้มีคำขออยู่ในระบบแล้ว (${(existing as any).trackingNo})` }, 409);
      }
    }

    // Check if record with this id already exists: If yes, update it
    const existingRecord = await c.env.DB.prepare(`SELECT id FROM irRewardApplication WHERE id = ?`).bind(id).first();
    if (existingRecord) {
      await c.env.DB.prepare(`
        UPDATE irRewardApplication SET
          trackingNo = ?, fiscalYear = ?, applicantUserId = COALESCE(?, applicantUserId), applicantName = ?, academicPosition = ?, department = ?, phone = ?, email = ?,
          bankName = ?, bankAccountNo = ?, idCardNo = ?, pdpaConsentAccepted = ?, pdpaConsentDate = ?,
          within24Months = ?, notForGraduation = ?, medNuAffiliationDeclared = ?, notPreviouslyClaimed = ?,
          requestType = ?, articleTitle = ?, journalName = ?, journalScope = ?, databaseName = ?, quartile = ?, isTier1Top10 = ?,
          authorRole = ?, articleType = ?, issn = ?, doi = ?, volumeIssue = ?, publishedDate = ?,
          claimedRewardAmount = ?, claimedPageChargeAmount = ?, approvedPageChargeAmount = ?, totalClaimedAmount = ?,
          currentStep = ?, status = ?, timelineJson = ?, attachmentsJson = ?, isOnlineReviewComplete = ?, deptCode = ?, docRunningNo = ?, officialDocDate = ?, disbursementDocRunningNo = ?, disbursementOfficialDocDate = ?, disbursementInternalDocNo = ?, databaseYear = ?, vol = ?, no = ?, publishMonth = ?, publishYear = ?, pages = ?, updatedAt = datetime('now')
        WHERE id = ?
      `).bind(
        resolvedTrackingNo, Number(fiscalYear) || 2570, resolvedApplicantUserId, applicantName, academicPosition, department, phone, email,
        '', '', '', pdpaConsentAccepted ? 1 : 0, pdpaConsentDate || '',
        within24Months ? 1 : 0, notForGraduation ? 1 : 0, medNuAffiliationDeclared ? 1 : 0, notPreviouslyClaimed ? 1 : 0,
        requestType, articleTitle, journalName, journalScope, resolvedDatabase, quartile, isTier1Top10 ? 1 : 0,
        authorRole, articleType, issn, doi, volumeIssue, publishedDate,
        Number(claimedRewardAmount) || 0, Number(claimedPageChargeAmount) || 0, Number(approvedPageChargeAmount) || 0, Number(totalClaimedAmount) || 0,
        Number(currentStep) || 1, status, JSON.stringify(timeline || []), JSON.stringify(attachments || []),
        isOnlineReviewComplete ? 1 : 0, deptCode, docRunningNo, officialDocDate, disbursementDocRunningNo, disbursementOfficialDocDate, disbursementInternalDocNo, databaseYear, vol, no, publishMonth, publishYear, pages,
        id
      ).run();
      return c.json({ status: 'updated', id, trackingNo: resolvedTrackingNo, applicantUserId: resolvedApplicantUserId }, 200);
    }

    await c.env.DB.prepare(`
      INSERT INTO irRewardApplication (
        id, trackingNo, fiscalYear, applicantUserId, applicantName, academicPosition, department, phone, email,
        bankName, bankAccountNo, idCardNo, pdpaConsentAccepted, pdpaConsentDate,
        within24Months, notForGraduation, medNuAffiliationDeclared, notPreviouslyClaimed,
        requestType, articleTitle, journalName, journalScope, databaseName, quartile, isTier1Top10,
        authorRole, articleType, issn, doi, volumeIssue, publishedDate,
        claimedRewardAmount, claimedPageChargeAmount, approvedPageChargeAmount, totalClaimedAmount,
        currentStep, status, timelineJson, attachmentsJson, isOnlineReviewComplete, deptCode, docRunningNo, officialDocDate, disbursementDocRunningNo, disbursementOfficialDocDate, disbursementInternalDocNo, databaseYear, vol, no, publishMonth, publishYear, pages, createdAt, updatedAt
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now')
      )
    `).bind(
      id,
      resolvedTrackingNo,
      Number(fiscalYear) || 2570,
      resolvedApplicantUserId,
      applicantName ?? '',
      academicPosition ?? '',
      department ?? '',
      phone ?? '',
      email ?? '',
      '',
      '',
      '',
      pdpaConsentAccepted ? 1 : 0,
      pdpaConsentDate || '',
      within24Months ? 1 : 0,
      notForGraduation ? 1 : 0,
      medNuAffiliationDeclared ? 1 : 0,
      notPreviouslyClaimed ? 1 : 0,
      requestType ?? 'both',
      articleTitle ?? '',
      journalName ?? '',
      journalScope ?? 'international',
      resolvedDatabase ?? 'Scopus',
      quartile ?? 'Q1',
      isTier1Top10 ? 1 : 0,
      authorRole ?? 'first_author',
      articleType ?? 'research_article',
      issn ?? '',
      doi ?? '',
      volumeIssue ?? '',
      publishedDate ?? '',
      Number(claimedRewardAmount) || 0,
      Number(claimedPageChargeAmount) || 0,
      Number(approvedPageChargeAmount) || 0,
      Number(totalClaimedAmount) || 0,
      Number(currentStep) || 1,
      status ?? 'submitted',
      JSON.stringify(timeline || []),
      JSON.stringify(attachments || []),
      isOnlineReviewComplete ? 1 : 0,
      deptCode ?? '',
      docRunningNo ?? '',
      officialDocDate ?? '',
      disbursementDocRunningNo ?? '',
      disbursementOfficialDocDate ?? '',
      disbursementInternalDocNo ?? '',
      databaseYear ?? '2025',
      vol ?? '',
      no ?? '',
      publishMonth ?? '',
      publishYear ?? '',
      pages ?? ''
    ).run();

    return c.json({ status: 'success', id, trackingNo: resolvedTrackingNo }, 201);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 4. Update Application Status & Workflow Documents (RBAC + Server-Side State Machine)
app.put('/api/rewards/:id', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;

    const id = c.req.param('id');
    const existingRow: any = await c.env.DB.prepare(
      `SELECT * FROM irRewardApplication WHERE id = ? LIMIT 1`
    ).bind(id).first();

    if (!existingRow) {
      return c.json({ error: `ไม่พบรายการคำขอรหัส ${id} ในฐานข้อมูล D1` }, 404);
    }

    await ensureRewardSchemaAndIndexes(c.env.DB);
    const rawBody = await c.req.json();
    const validation = validateAndNormalizeApplicationUpdate(ctx, existingRow, rawBody);
    if (!validation.ok) {
      return c.json({ error: validation.error }, validation.status);
    }
    const body = validation.normalized;
    const resolvedApplicantUserId =
      body.applicantUserId ??
      (body.email || body.applicantName
        ? await resolveUserIdByEmailOrName(c.env.DB, body.email ?? existingRow.email, body.applicantName ?? existingRow.applicantName)
        : undefined);

    const {
      trackingNo,
      fiscalYear,
      applicantName,
      academicPosition,
      department,
      phone,
      email,
      pdpaConsentAccepted,
      pdpaConsentDate,
      within24Months,
      notForGraduation,
      medNuAffiliationDeclared,
      notPreviouslyClaimed,
      requestType,
      articleTitle,
      journalName,
      journalScope,
      database,
      databaseName,
      quartile,
      isTier1Top10,
      authorRole,
      articleType,
      issn,
      doi,
      volumeIssue,
      publishedDate,
      claimedRewardAmount,
      claimedPageChargeAmount,
      approvedPageChargeAmount,
      totalClaimedAmount,
      status,
      currentStep,
      internalDocNo,
      researchDocRecNo,
      financeDocRecNo,
      disbursementVoucherNo,
      blueSlipNo,
      budgetExpenseCode,
      actualPaidAmount,
      paymentStatus,
      paymentDate,
      paymentTransferSlipUrl,
      coordinatorNotes,
      timeline,
      attachments,
      isOnlineReviewComplete,
      deptCode,
      docRunningNo,
      officialDocDate,
      disbursementDocRunningNo,
      disbursementOfficialDocDate,
      disbursementInternalDocNo,
      databaseYear,
      vol,
      no,
      publishMonth,
      publishYear,
      pages
    } = body;

    let updates: string[] = ["updatedAt = datetime('now')"];
    const params: any[] = [];

    if (trackingNo !== undefined) { updates.push('trackingNo = ?'); params.push(trackingNo); }
    if (fiscalYear !== undefined) { updates.push('fiscalYear = ?'); params.push(Number(fiscalYear)); }
    if (resolvedApplicantUserId) { updates.push('applicantUserId = ?'); params.push(resolvedApplicantUserId); }
    if (applicantName !== undefined) { updates.push('applicantName = ?'); params.push(applicantName); }
    if (academicPosition !== undefined) { updates.push('academicPosition = ?'); params.push(academicPosition); }
    if (department !== undefined) { updates.push('department = ?'); params.push(department); }
    if (phone !== undefined) { updates.push('phone = ?'); params.push(phone); }
    if (email !== undefined) { updates.push('email = ?'); params.push(email); }
    // PDPA Data Minimization: never persist bankName, bankAccountNo, or idCardNo
    updates.push("bankName = ''", "bankAccountNo = ''", "idCardNo = ''");
    if (pdpaConsentAccepted !== undefined) { updates.push('pdpaConsentAccepted = ?'); params.push(pdpaConsentAccepted ? 1 : 0); }
    if (pdpaConsentDate !== undefined) { updates.push('pdpaConsentDate = ?'); params.push(pdpaConsentDate); }
    if (within24Months !== undefined) { updates.push('within24Months = ?'); params.push(within24Months ? 1 : 0); }
    if (notForGraduation !== undefined) { updates.push('notForGraduation = ?'); params.push(notForGraduation ? 1 : 0); }
    if (medNuAffiliationDeclared !== undefined) { updates.push('medNuAffiliationDeclared = ?'); params.push(medNuAffiliationDeclared ? 1 : 0); }
    if (notPreviouslyClaimed !== undefined) { updates.push('notPreviouslyClaimed = ?'); params.push(notPreviouslyClaimed ? 1 : 0); }
    if (requestType !== undefined) { updates.push('requestType = ?'); params.push(requestType); }
    if (articleTitle !== undefined) { updates.push('articleTitle = ?'); params.push(articleTitle); }
    if (journalName !== undefined) { updates.push('journalName = ?'); params.push(journalName); }
    if (journalScope !== undefined) { updates.push('journalScope = ?'); params.push(journalScope); }
    if (databaseName !== undefined || database !== undefined) { updates.push('databaseName = ?'); params.push(databaseName || database); }
    if (quartile !== undefined) { updates.push('quartile = ?'); params.push(quartile); }
    if (isTier1Top10 !== undefined) { updates.push('isTier1Top10 = ?'); params.push(isTier1Top10 ? 1 : 0); }
    if (authorRole !== undefined) { updates.push('authorRole = ?'); params.push(authorRole); }
    if (articleType !== undefined) { updates.push('articleType = ?'); params.push(articleType); }
    if (issn !== undefined) { updates.push('issn = ?'); params.push(issn); }
    if (doi !== undefined) { updates.push('doi = ?'); params.push(doi); }
    if (volumeIssue !== undefined) { updates.push('volumeIssue = ?'); params.push(volumeIssue); }
    if (publishedDate !== undefined) { updates.push('publishedDate = ?'); params.push(publishedDate); }
    if (claimedRewardAmount !== undefined) { updates.push('claimedRewardAmount = ?'); params.push(Number(claimedRewardAmount)); }
    if (claimedPageChargeAmount !== undefined) { updates.push('claimedPageChargeAmount = ?'); params.push(Number(claimedPageChargeAmount)); }
    if (approvedPageChargeAmount !== undefined) { updates.push('approvedPageChargeAmount = ?'); params.push(Number(approvedPageChargeAmount)); }
    if (totalClaimedAmount !== undefined) { updates.push('totalClaimedAmount = ?'); params.push(Number(totalClaimedAmount)); }
    if (status !== undefined) { updates.push('status = ?'); params.push(status); }
    if (currentStep !== undefined) { updates.push('currentStep = ?'); params.push(currentStep); }
    if (internalDocNo !== undefined) { updates.push('internalDocNo = ?'); params.push(internalDocNo); }
    if (researchDocRecNo !== undefined) { updates.push('researchDocRecNo = ?'); params.push(researchDocRecNo); }
    if (financeDocRecNo !== undefined) { updates.push('financeDocRecNo = ?'); params.push(financeDocRecNo); }
    if (disbursementVoucherNo !== undefined) { updates.push('disbursementVoucherNo = ?'); params.push(disbursementVoucherNo); }
    if (blueSlipNo !== undefined) { updates.push('blueSlipNo = ?'); params.push(blueSlipNo); }
    if (budgetExpenseCode !== undefined) { updates.push('budgetExpenseCode = ?'); params.push(budgetExpenseCode); }
    if (actualPaidAmount !== undefined) { updates.push('actualPaidAmount = ?'); params.push(actualPaidAmount); }
    if (paymentStatus !== undefined) { updates.push('paymentStatus = ?'); params.push(paymentStatus); }
    if (paymentDate !== undefined) { updates.push('paymentDate = ?'); params.push(paymentDate); }
    if (paymentTransferSlipUrl !== undefined) { updates.push('paymentTransferSlipUrl = ?'); params.push(paymentTransferSlipUrl); }
    if (coordinatorNotes !== undefined) { updates.push('coordinatorNotes = ?'); params.push(coordinatorNotes); }
    if (timeline !== undefined) { updates.push('timelineJson = ?'); params.push(JSON.stringify(timeline)); }
    if (attachments !== undefined) { updates.push('attachmentsJson = ?'); params.push(JSON.stringify(attachments)); }
    if (isOnlineReviewComplete !== undefined) { updates.push('isOnlineReviewComplete = ?'); params.push(isOnlineReviewComplete ? 1 : 0); }
    if (deptCode !== undefined) { updates.push('deptCode = ?'); params.push(deptCode); }
    if (docRunningNo !== undefined) { updates.push('docRunningNo = ?'); params.push(docRunningNo); }
    if (officialDocDate !== undefined) { updates.push('officialDocDate = ?'); params.push(officialDocDate); }
    if (disbursementDocRunningNo !== undefined) { updates.push('disbursementDocRunningNo = ?'); params.push(disbursementDocRunningNo); }
    if (disbursementOfficialDocDate !== undefined) { updates.push('disbursementOfficialDocDate = ?'); params.push(disbursementOfficialDocDate); }
    if (disbursementInternalDocNo !== undefined) { updates.push('disbursementInternalDocNo = ?'); params.push(disbursementInternalDocNo); }
    if (databaseYear !== undefined) { updates.push('databaseYear = ?'); params.push(databaseYear); }
    if (vol !== undefined) { updates.push('vol = ?'); params.push(vol); }
    if (no !== undefined) { updates.push('no = ?'); params.push(no); }
    if (publishMonth !== undefined) { updates.push('publishMonth = ?'); params.push(publishMonth); }
    if (publishYear !== undefined) { updates.push('publishYear = ?'); params.push(publishYear); }
    if (pages !== undefined) { updates.push('pages = ?'); params.push(pages); }

    params.push(id);
    const sql = `UPDATE irRewardApplication SET ${updates.join(', ')} WHERE id = ?`;
    const result = await c.env.DB.prepare(sql).bind(...params).run();

    if (!result.meta || result.meta.changes === 0) {
      return c.json({ error: `ไม่พบรายการคำขอรหัส ${id} ในฐานข้อมูล D1` }, 404);
    }

    return c.json({ status: 'updated', id, changes: result.meta.changes });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 5. Delete Application (RBAC Protected)
app.delete('/api/rewards/:id', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;

    const id = c.req.param('id');
    const existingRow: any = await c.env.DB.prepare(
      `SELECT id, email, applicantName, department, status, paymentStatus FROM irRewardApplication WHERE id = ? LIMIT 1`
    ).bind(id).first();

    if (!existingRow) {
      return c.json({ error: 'ไม่พบรายการคำขอที่ต้องการลบ' }, 404);
    }

    if (ctx.effectiveRole !== 'admin') {
      const isDraftOrTrash = existingRow.status === 'draft' || existingRow.status === 'trash';
      if (!isDraftOrTrash || existingRow.paymentStatus === 'transferred') {
        return c.json({ error: 'เฉพาะผู้ดูแลระบบเท่านั้นที่มีสิทธิ์ลบคำขอที่ส่งเข้าระบบแล้วแบบถาวร' }, 403);
      }
      const isOwner = isApplicationOwnedByActor(ctx.effectiveUser, existingRow);
      const isAllowedStaff =
        ctx.effectiveRole === 'coordinator' ||
        (ctx.effectiveRole === 'dept_secretary' && isSameDepartmentServer(ctx.effectiveUser.department, existingRow.department));
      if (!isOwner && !isAllowedStaff) {
        return c.json({ error: 'สิทธิ์ไม่เพียงพอในการลบรายการนี้' }, 403);
      }
    }

    await c.env.DB.prepare(`DELETE FROM irRewardApplication WHERE id = ?`).bind(id).run();
    await c.env.DB.prepare(`DELETE FROM irRewardAttachmentBlob WHERE applicationId = ?`).bind(id).run().catch(() => {});
    return c.json({ status: 'deleted', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 6. Admin: Reconcile & Backfill applicantUserId / researcherUserId Foreign Keys across D1
app.post('/api/rewards/reconcile-user-ids', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    if (!authRes.context.realActor.roles.includes('admin')) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่สั่งเชื่อมโยง Foreign Key ทั้งฐานข้อมูลได้' }, 403);
    }

    await ensureRewardSchemaAndIndexes(c.env.DB);
    await ensureNuDisbursementTable(c.env.DB);

    const { results: users } = await c.env.DB.prepare(
      `SELECT id, name, email, shortNameEn, aliasesJson FROM irUser WHERE isDeleted = 0 OR isDeleted IS NULL`
    ).all();
    const userList: any[] = users || [];

    const matchUser = (email?: string, rawName?: string): string | null => {
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanEmail) {
        const byEmail = userList.find((u) => String(u.email || '').trim().toLowerCase() === cleanEmail);
        if (byEmail) return byEmail.id;
      }
      const cleanName = String(rawName || '').trim().toLowerCase();
      if (!cleanName) return null;
      for (const u of userList) {
        const uName = String(u.name || '').trim().toLowerCase();
        const uShort = String(u.shortNameEn || '').trim().toLowerCase();
        if (uName === cleanName || (uShort && uShort === cleanName)) return u.id;
        if (uName && (uName.includes(cleanName) || cleanName.includes(uName)) && cleanName.length >= 6) {
          return u.id;
        }
        if (u.aliasesJson) {
          try {
            const al = JSON.parse(u.aliasesJson);
            if (Array.isArray(al) && al.some((a: any) => String(a.shortName || a || '').trim().toLowerCase() === cleanName)) {
              return u.id;
            }
          } catch {}
        }
      }
      return null;
    };

    const { results: apps } = await c.env.DB.prepare(
      `SELECT id, trackingNo, email, applicantName, applicantUserId FROM irRewardApplication`
    ).all();
    let linkedApplications = 0;
    const trackingToUserId = new Map<string, string>();

    for (const a of (apps || []) as any[]) {
      const matchedId = matchUser(a.email, a.applicantName);
      if (matchedId) {
        if (a.trackingNo) trackingToUserId.set(String(a.trackingNo), matchedId);
        if (a.applicantUserId !== matchedId) {
          await c.env.DB.prepare(`UPDATE irRewardApplication SET applicantUserId = ? WHERE id = ?`)
            .bind(matchedId, a.id)
            .run();
          linkedApplications++;
        }
      }
    }

    const { results: nuRows } = await c.env.DB.prepare(
      `SELECT id, researcherName, matchedFacultyTrackingNo, researcherUserId FROM irNuDisbursement`
    ).all();
    let linkedNuDisbursements = 0;

    for (const nr of (nuRows || []) as any[]) {
      const viaTracking = nr.matchedFacultyTrackingNo ? trackingToUserId.get(String(nr.matchedFacultyTrackingNo)) : null;
      const matchedId = viaTracking || matchUser(undefined, nr.researcherName);
      if (matchedId && nr.researcherUserId !== matchedId) {
        await c.env.DB.prepare(`UPDATE irNuDisbursement SET researcherUserId = ? WHERE id = ?`)
          .bind(matchedId, nr.id)
          .run();
        linkedNuDisbursements++;
      }
    }

    return c.json({
      status: 'reconciled',
      linkedApplications,
      linkedNuDisbursements,
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 7. Upload Attachment or Payment Transfer Slip (Stored in dedicated irRewardAttachmentBlob table)
app.post('/api/rewards/:id/attachments', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;
    await ensureRewardSchemaAndIndexes(c.env.DB);

    const appId = c.req.param('id');
    const appRow: any = await c.env.DB.prepare(
      `SELECT id, email, applicantName, department, attachmentsJson FROM irRewardApplication WHERE id = ? LIMIT 1`
    ).bind(appId).first();

    if (!appRow) {
      return c.json({ error: 'ไม่พบคำขอที่ต้องการแนบไฟล์' }, 404);
    }

    const isOwner = isApplicationOwnedByActor(ctx.effectiveUser, appRow);
    const isSameDept = isSameDepartmentServer(ctx.effectiveUser.department, appRow.department);
    const body = await c.req.json();
    const {
      category = 'general',
      title = 'เอกสารแนบ',
      fileName,
      mimeType = 'application/pdf',
      dataBase64,
    } = body;

    if (!fileName || !dataBase64) {
      return c.json({ error: 'กรุณาระบุชื่อไฟล์และข้อมูลไฟล์ (fileName, dataBase64)' }, 400);
    }

    // Transfer slip upload restricted to finance or admin
    if (category === 'transfer_slip' && ctx.effectiveRole !== 'finance' && ctx.effectiveRole !== 'admin') {
      return c.json({ error: 'เฉพาะเจ้าหน้าที่การเงินหรือผู้ดูแลระบบเท่านั้นที่แนบสลิปโอนเงินได้' }, 403);
    }

    if (
      ctx.effectiveRole === 'researcher' && !isOwner
    ) {
      return c.json({ error: 'สิทธิ์ไม่เพียงพอในการแนบไฟล์ให้คำขอของผู้อื่น' }, 403);
    }
    if (ctx.effectiveRole === 'dept_secretary' && !isOwner && !isSameDept) {
      return c.json({ error: 'เลขาภาควิชาสามารถแนบไฟล์ได้เฉพาะคำขอในภาควิชาเดียวกันเท่านั้น' }, 403);
    }

    // Clean data URL prefix if present
    const cleanBase64 = String(dataBase64).includes(',')
      ? String(dataBase64).split(',')[1]
      : String(dataBase64);
    const sizeBytes = Math.floor((cleanBase64.length * 3) / 4);
    if (sizeBytes > 2 * 1024 * 1024) {
      return c.json({ error: 'ขนาดไฟล์เกินกำหนด 2 MB กรุณาย่อขนาดภาพหรือไฟล์ PDF ก่อนอัปโหลด' }, 400);
    }

    const fileId = `file-${crypto.randomUUID()}`;
    await c.env.DB.prepare(`
      INSERT INTO irRewardAttachmentBlob (id, applicationId, category, fileName, mimeType, sizeBytes, dataBase64, uploadedBy, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).bind(
      fileId,
      appId,
      category,
      fileName,
      mimeType,
      sizeBytes,
      cleanBase64,
      ctx.realActor.email
    ).run();

    const fileUrl = `https://iram-backend.tinnakornh.workers.dev/api/rewards/files/${fileId}`;

    // Append metadata to attachmentsJson (and paymentTransferSlipUrl if transfer_slip)
    let attachments: any[] = [];
    try {
      attachments = appRow.attachmentsJson ? JSON.parse(appRow.attachmentsJson) : [];
    } catch {}
    const today = new Date().toISOString().split('T')[0];
    const attachmentEntry = {
      id: fileId,
      title: category === 'transfer_slip' ? 'หลักฐานสลิปการโอนเงิน' : title,
      type: category === 'transfer_slip' ? 'transfer_slip' : category,
      fileUrl,
      fileName,
      fileSize: `${Math.max(1, Math.round(sizeBytes / 1024))} KB`,
      uploadedAt: today,
      verified: category === 'transfer_slip' || ctx.effectiveRole === 'coordinator' || ctx.effectiveRole === 'admin',
    };
    const nextAttachments = [
      ...attachments.filter((a: any) => (category === 'transfer_slip' ? a.type !== 'transfer_slip' : true)),
      attachmentEntry,
    ];

    if (category === 'transfer_slip') {
      await c.env.DB.prepare(
        `UPDATE irRewardApplication SET paymentTransferSlipUrl = ?, attachmentsJson = ?, updatedAt = datetime('now') WHERE id = ?`
      ).bind(fileUrl, JSON.stringify(nextAttachments), appId).run();
    } else {
      await c.env.DB.prepare(
        `UPDATE irRewardApplication SET attachmentsJson = ?, updatedAt = datetime('now') WHERE id = ?`
      ).bind(JSON.stringify(nextAttachments), appId).run();
    }

    return c.json({
      status: 'uploaded',
      fileId,
      fileUrl,
      attachment: attachmentEntry,
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 8. Download / View Protected Attachment or Transfer Slip (RBAC & PDPA Protected)
app.get('/api/rewards/files/:fileId', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    await ensureRewardSchemaAndIndexes(c.env.DB);

    const fileId = c.req.param('fileId');
    const fileRow: any = await c.env.DB.prepare(
      `SELECT b.*, a.email, a.applicantName, a.department, a.status
       FROM irRewardAttachmentBlob b
       JOIN irRewardApplication a ON b.applicationId = a.id
       WHERE b.id = ? LIMIT 1`
    ).bind(fileId).first();

    if (!fileRow) {
      return c.json({ error: 'ไม่พบไฟล์เอกสารที่ระบุ' }, 404);
    }

    if (!canActorViewApplicationRow(authRes.context, fileRow)) {
      return c.json({ error: 'สิทธิ์ไม่เพียงพอในการเปิดดูไฟล์แนบนี้' }, 403);
    }

    return c.json({
      id: fileRow.id,
      applicationId: fileRow.applicationId,
      category: fileRow.category,
      fileName: fileRow.fileName,
      mimeType: fileRow.mimeType,
      sizeBytes: fileRow.sizeBytes,
      dataUrl: `data:${fileRow.mimeType};base64,${fileRow.dataBase64}`,
      createdAt: fileRow.createdAt,
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// === REWARD USER REGISTRY & PROFILE ENDPOINTS ===

type RewardRole = 'researcher' | 'dept_secretary' | 'coordinator' | 'finance' | 'executive' | 'admin';

function normalizeRole(roleStr?: string): RewardRole {
  if (!roleStr) return 'researcher';
  const r = roleStr.toLowerCase().trim();
  if (r === 'admin') return 'admin';
  if (r === 'dept_secretary' || r === 'department_secretary' || r === 'dept-secretary') return 'dept_secretary';
  if (r === 'coordinator' || r === 'staff') return 'coordinator';
  if (r === 'finance') return 'finance';
  if (r === 'executive') return 'executive';
  return 'researcher';
}

function parseRoles(rolesJson?: string | null, primaryRole?: string): RewardRole[] {
  const normPrimary = normalizeRole(primaryRole);
  if (rolesJson) {
    try {
      const parsed = JSON.parse(rolesJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const unique = Array.from(new Set<RewardRole>(parsed.map((x: string) => normalizeRole(x))));
        if (!unique.includes(normPrimary)) unique.unshift(normPrimary);
        return unique;
      }
    } catch (e) {}
  }
  return [normPrimary];
}

// 1. Get All Users (for Admin Console & Profile Selectors)
app.get('/api/users', async (c) => {
  try {
    const { results } = await c.env.DB.prepare(`
      SELECT 
        u.id, 
        u.name, 
        u.email, 
        u.role, 
        u.title, 
        u.firstName, 
        u.lastName, 
        u.titleTh,
        u.firstNameTh,
        u.lastNameTh,
        u.titleEn,
        u.firstNameEn,
        u.lastNameEn,
        u.shortNameEn,
        u.aliasesJson,
        u.employeeId, 
        u.phone, 
        u.bankName, 
        u.bankAccountNo, 
        u.idCardNo, 
        u.academicPosition, 
        u.administrativePosition, 
        u.rolesJson, 
        u.lastLoginAt, 
        u.isDeleted,
        COALESCE(u.department, p.department, 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร') as department,
        COALESCE(u.scopusAuthorId, p.scopusAuthorId) as scopusAuthorId,
        COALESCE(u.orcid, p.orcid) as orcid,
        COALESCE(p.status, 'active') as status
      FROM irUser u
      LEFT JOIN irResearcherProfile p ON u.id = p.userId
      WHERE u.isDeleted = 0 OR u.isDeleted IS NULL
      ORDER BY 
        CASE 
          WHEN LOWER(u.role) = 'admin' THEN 1
          WHEN LOWER(u.role) = 'coordinator' OR LOWER(u.role) = 'staff' THEN 2
          WHEN LOWER(u.role) = 'finance' THEN 3
          WHEN LOWER(u.role) = 'executive' THEN 4
          ELSE 5
        END,
        u.name ASC
    `).all();

    const users = (results || []).map((row: any) => {
      const primaryRole = normalizeRole(row.role);
      const roles = parseRoles(row.rolesJson, primaryRole);
      return {
        id: row.id,
        name: row.name,
        titleTh: row.titleTh || undefined,
        firstNameTh: row.firstNameTh || undefined,
        lastNameTh: row.lastNameTh || undefined,
        titleEn: row.titleEn || undefined,
        firstNameEn: row.firstNameEn || undefined,
        lastNameEn: row.lastNameEn || undefined,
        shortNameEn: row.shortNameEn || undefined,
        aliases: row.aliasesJson ? JSON.parse(row.aliasesJson) : [],
        academicPosition: row.academicPosition || row.titleTh || row.title || 'อาจารย์ / นักวิจัย',
        administrativePosition: row.administrativePosition || '',
        department: row.department || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
        scopusAuthorId: row.scopusAuthorId || undefined,
        orcid: row.orcid || undefined,
        phone: row.phone || '',
        email: row.email,
        bankName: '',
        bankAccountNo: '',
        idCardNo: '',
        role: primaryRole,
        roles: roles,
        isNuAccount: row.email?.toLowerCase().endsWith('@nu.ac.th') ?? true,
        status: (row.status === 'suspended' ? 'suspended' : 'active'),
        lastLoginAt: row.lastLoginAt || undefined,
        createdAt: row.createdAt || undefined,
      };
    });

    const optCtx = await getOptionalRewardAuthContext(c);
    const sanitizedUsers = users.map((u: any) => sanitizeUserRowForPDPA(optCtx, u));

    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    return c.json(sanitizedUsers);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 2. Get User Profile by Email (e.g. for Google SSO login - PDPA Protected)
app.get('/api/users/profile/:email', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    const email = c.req.param('email').trim().toLowerCase();
    const row: any = await c.env.DB.prepare(`
      SELECT 
        u.id, 
        u.name, 
        u.email, 
        u.role, 
        u.title, 
        u.titleTh,
        u.firstNameTh,
        u.lastNameTh,
        u.titleEn,
        u.firstNameEn,
        u.lastNameEn,
        u.shortNameEn,
        u.aliasesJson,
        u.phone, 
        u.bankName, 
        u.bankAccountNo, 
        u.idCardNo, 
        u.academicPosition, 
        u.administrativePosition, 
        u.rolesJson, 
        u.lastLoginAt, 
        COALESCE(u.department, p.department, 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร') as department,
        COALESCE(u.scopusAuthorId, p.scopusAuthorId) as scopusAuthorId,
        COALESCE(u.orcid, p.orcid) as orcid,
        COALESCE(p.status, 'active') as status
      FROM irUser u
      LEFT JOIN irResearcherProfile p ON u.id = p.userId
      WHERE LOWER(u.email) = ? OR u.id = ?
      LIMIT 1
    `).bind(email, email).first();

    if (!row) {
      return c.json({ error: 'User not found' }, 404);
    }

    const primaryRole = normalizeRole(row.role);
    const roles = parseRoles(row.rolesJson, primaryRole);

    const profileObj = {
      id: row.id,
      name: row.name,
      titleTh: row.titleTh || undefined,
      firstNameTh: row.firstNameTh || undefined,
      lastNameTh: row.lastNameTh || undefined,
      titleEn: row.titleEn || undefined,
      firstNameEn: row.firstNameEn || undefined,
      lastNameEn: row.lastNameEn || undefined,
      shortNameEn: row.shortNameEn || undefined,
      aliases: row.aliasesJson ? JSON.parse(row.aliasesJson) : [],
      academicPosition: row.academicPosition || row.titleTh || row.title || 'อาจารย์ / นักวิจัย',
      administrativePosition: row.administrativePosition || '',
      department: row.department || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
      scopusAuthorId: row.scopusAuthorId || undefined,
      orcid: row.orcid || undefined,
      phone: row.phone || '',
      email: row.email,
      bankName: '',
      bankAccountNo: '',
      idCardNo: '',
      role: primaryRole,
      roles: roles,
      isNuAccount: row.email?.toLowerCase().endsWith('@nu.ac.th') ?? true,
      status: (row.status === 'suspended' ? 'suspended' : 'active'),
      lastLoginAt: row.lastLoginAt || undefined,
    };

    return c.json(sanitizeUserRowForPDPA(optCtx, profileObj));
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 3. Upsert / Create User (with Role Self-Escalation Guard)
app.post('/api/users', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    const body = await c.req.json();
    const {
      id = `user-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      name,
      email,
      academicPosition = 'อาจารย์ / นักวิจัย',
      administrativePosition = '',
      department = 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
      phone = '',
      role = 'researcher',
      roles = ['researcher'],
      status = 'active',
      lastLoginAt = new Date().toISOString(),
      titleTh,
      firstNameTh,
      lastNameTh,
      titleEn,
      firstNameEn,
      lastNameEn,
      shortNameEn,
      scopusAuthorId,
      orcid
    } = body;

    if (!email) {
      return c.json({ error: 'Email is required' }, 400);
    }

    const cleanEmail = email.trim().toLowerCase();
    // Check existing first so we preserve existing roles unless caller is authorized to assign roles
    const existing: any = await c.env.DB.prepare('SELECT * FROM irUser WHERE LOWER(email) = ?').bind(cleanEmail).first();
    const userId = existing ? existing.id : id;

    const callerIsAdmin = Boolean(optCtx && optCtx.realActor.roles.includes('admin'));
    const callerIsSameDeptSec = Boolean(
      optCtx &&
      optCtx.effectiveRole === 'dept_secretary' &&
      isSameDepartmentServer(optCtx.effectiveUser.department, department || existing?.department)
    );

    let cleanRole: RewardRole = existing ? normalizeRole(existing.role) : 'researcher';
    let rolesJson: string = existing?.rolesJson || JSON.stringify(['researcher']);

    const requestedRole = normalizeRole(role);
    const requestedRolesList = Array.from(
      new Set<RewardRole>([requestedRole, ...((Array.isArray(roles) ? roles : [requestedRole]) as string[]).map((x) => normalizeRole(x))])
    );

    if (callerIsAdmin) {
      cleanRole = requestedRole;
      rolesJson = JSON.stringify(requestedRolesList);
    } else if (callerIsSameDeptSec) {
      // Dept secretary can only assign researcher or dept_secretary within their own department
      const safeSecRoles: RewardRole[] = requestedRolesList.filter((r) => r === 'researcher' || r === 'dept_secretary');
      cleanRole = safeSecRoles.includes(requestedRole) ? requestedRole : 'researcher';
      rolesJson = JSON.stringify(safeSecRoles.length > 0 ? safeSecRoles : ['researcher']);
    }

    let computedShortName = shortNameEn;
    if (!computedShortName && lastNameEn && firstNameEn) {
      computedShortName = `${lastNameEn.trim()} ${firstNameEn.trim()[0].toUpperCase()}.`;
    }

    if (existing) {
      await c.env.DB.prepare(`
        UPDATE irUser SET
          name = COALESCE(?, name),
          titleTh = COALESCE(?, titleTh),
          firstNameTh = COALESCE(?, firstNameTh),
          lastNameTh = COALESCE(?, lastNameTh),
          titleEn = COALESCE(?, titleEn),
          firstNameEn = COALESCE(?, firstNameEn),
          lastNameEn = COALESCE(?, lastNameEn),
          shortNameEn = COALESCE(?, shortNameEn),
          academicPosition = ?,
          administrativePosition = ?,
          department = COALESCE(?, department),
          scopusAuthorId = COALESCE(?, scopusAuthorId),
          orcid = COALESCE(?, orcid),
          phone = ?,
          bankName = ?,
          bankAccountNo = ?,
          idCardNo = ?,
          role = ?,
          rolesJson = ?,
          lastLoginAt = COALESCE(?, lastLoginAt)
        WHERE id = ?
      `).bind(
        name ?? null,
        titleTh ?? null,
        firstNameTh ?? null,
        lastNameTh ?? null,
        titleEn ?? null,
        firstNameEn ?? null,
        lastNameEn ?? null,
        computedShortName ?? null,
        academicPosition,
        administrativePosition,
        department,
        scopusAuthorId ?? null,
        orcid ?? null,
        phone,
        '',
        '',
        '',
        cleanRole,
        rolesJson,
        lastLoginAt,
        userId
      ).run();
    } else {
      await c.env.DB.prepare(`
        INSERT INTO irUser (
          id, name, email, role, academicPosition, administrativePosition, phone,
          bankName, bankAccountNo, idCardNo, rolesJson, lastLoginAt, isDeleted,
          titleTh, firstNameTh, lastNameTh, titleEn, firstNameEn, lastNameEn,
          shortNameEn, department, scopusAuthorId, orcid
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, 0,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
      `).bind(
        userId,
        name || cleanEmail.split('@')[0],
        cleanEmail,
        cleanRole,
        academicPosition,
        administrativePosition,
        phone,
        '',
        '',
        '',
        rolesJson,
        lastLoginAt,
        titleTh ?? null,
        firstNameTh ?? null,
        lastNameTh ?? null,
        titleEn ?? null,
        firstNameEn ?? null,
        lastNameEn ?? null,
        computedShortName ?? null,
        department,
        scopusAuthorId ?? null,
        orcid ?? null
      ).run();
    }

    return c.json({ status: 'success', id: userId, email: cleanEmail });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 4. Update User Profile by ID (with Progression, Role Guard & Audit History Logging)
app.put('/api/users/profile/:id', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    const id = c.req.param('id');
    const body = await c.req.json();
    const {
      email,
      name,
      titleTh,
      firstNameTh,
      lastNameTh,
      titleEn,
      firstNameEn,
      lastNameEn,
      shortNameEn,
      academicPosition,
      administrativePosition,
      department,
      scopusAuthorId,
      orcid,
      phone,
      role,
      roles,
      status,
      lastLoginAt,
      effectiveDate = new Date().toISOString().split('T')[0],
      changeReason = 'การปรับปรุงข้อมูลประวัติ/การเลื่อนตำแหน่งทางวิชาการ'
    } = body;

    // Fetch existing user to detect promotions and changes
    const existing: any = await c.env.DB.prepare('SELECT * FROM irUser WHERE id = ? OR LOWER(email) = LOWER(?)').bind(id, id).first();
    if (!existing) {
      return c.json({ error: 'User not found' }, 404);
    }

    // 1. Audit Log: Academic Position Promotion (ผศ. -> รศ. -> ศ.)
    if (academicPosition !== undefined && existing.academicPosition && existing.academicPosition !== academicPosition) {
      const historyId = crypto.randomUUID();
      await c.env.DB.prepare(`
        INSERT INTO irResearcherProfileHistory (id, userId, changedField, oldValue, newValue, effectiveDate, reason)
        VALUES (?, ?, 'academicPosition', ?, ?, ?, ?)
      `).bind(historyId, existing.id, existing.academicPosition, academicPosition, effectiveDate, changeReason).run();
    }

    // 2. Audit Log: Title Change
    if (titleTh !== undefined && existing.titleTh && existing.titleTh !== titleTh) {
      const historyId = crypto.randomUUID();
      await c.env.DB.prepare(`
        INSERT INTO irResearcherProfileHistory (id, userId, changedField, oldValue, newValue, effectiveDate, reason)
        VALUES (?, ?, 'titleTh', ?, ?, ?, ?)
      `).bind(historyId, existing.id, existing.titleTh, titleTh, effectiveDate, changeReason).run();
    }

    // 3. Audit Log: Name/Surname Change & Short Name Alias Preservation
    let aliases = [];
    try {
      if (existing.aliasesJson) aliases = JSON.parse(existing.aliasesJson);
    } catch (e) {}

    let computedShortName = shortNameEn !== undefined ? shortNameEn : existing.shortNameEn;
    const finalFirstEn = firstNameEn !== undefined ? firstNameEn : existing.firstNameEn;
    const finalLastEn = lastNameEn !== undefined ? lastNameEn : existing.lastNameEn;
    if (finalFirstEn && finalLastEn) {
      const newCalc = `${finalLastEn.trim()} ${finalFirstEn.trim()[0].toUpperCase()}.`;
      if (shortNameEn === undefined) {
        computedShortName = newCalc;
      }
    }

    if (existing.shortNameEn && computedShortName && existing.shortNameEn !== computedShortName) {
      // Archive old shortName into aliasesJson
      if (!aliases.some((a: any) => a.shortName === existing.shortNameEn)) {
        aliases.push({ shortName: existing.shortNameEn, type: 'former_name', archivedAt: effectiveDate });
      }
    }

    const updates: string[] = ["updatedAt = datetime('now')"];
    const params: any[] = [];

    if (email !== undefined && typeof email === 'string' && email.trim()) {
      const cleanEmail = email.trim().toLowerCase();
      const emailConflict: any = await c.env.DB.prepare('SELECT id FROM irUser WHERE LOWER(email) = ? AND id != ?').bind(cleanEmail, existing.id).first();
      if (emailConflict) {
        return c.json({ error: `อีเมล ${cleanEmail} ถูกใช้งานโดยบัญชีอื่นแล้ว` }, 409);
      }
      updates.push('email = ?');
      params.push(cleanEmail);
    }
    if (name !== undefined) { updates.push('name = ?'); params.push(name); }
    if (titleTh !== undefined) { updates.push('titleTh = ?'); params.push(titleTh); }
    if (firstNameTh !== undefined) { updates.push('firstNameTh = ?'); params.push(firstNameTh); }
    if (lastNameTh !== undefined) { updates.push('lastNameTh = ?'); params.push(lastNameTh); }
    if (titleEn !== undefined) { updates.push('titleEn = ?'); params.push(titleEn); }
    if (firstNameEn !== undefined) { updates.push('firstNameEn = ?'); params.push(firstNameEn); }
    if (lastNameEn !== undefined) { updates.push('lastNameEn = ?'); params.push(lastNameEn); }
    if (computedShortName !== undefined) { updates.push('shortNameEn = ?'); params.push(computedShortName); }
    if (aliases.length > 0) { updates.push('aliasesJson = ?'); params.push(JSON.stringify(aliases)); }
    if (academicPosition !== undefined) { updates.push('academicPosition = ?'); params.push(academicPosition); }
    if (administrativePosition !== undefined) { updates.push('administrativePosition = ?'); params.push(administrativePosition); }
    if (department !== undefined) { updates.push('department = ?'); params.push(department); }
    if (scopusAuthorId !== undefined) { updates.push('scopusAuthorId = ?'); params.push(scopusAuthorId); }
    if (orcid !== undefined) { updates.push('orcid = ?'); params.push(orcid); }
    if (phone !== undefined) { updates.push('phone = ?'); params.push(phone); }
    // PDPA Data Minimization: clear any stored bankName, bankAccountNo, or idCardNo on profile update
    updates.push("bankName = ''", "bankAccountNo = ''", "idCardNo = ''");
    const callerIsAdmin = Boolean(optCtx && optCtx.realActor.roles.includes('admin'));
    const callerIsSameDeptSec = Boolean(
      optCtx &&
      optCtx.effectiveRole === 'dept_secretary' &&
      isSameDepartmentServer(optCtx.effectiveUser.department, department ?? existing.department)
    );

    if (role !== undefined && (callerIsAdmin || callerIsSameDeptSec)) {
      const targetNormRole = normalizeRole(role);
      if (callerIsAdmin || targetNormRole === 'researcher' || targetNormRole === 'dept_secretary') {
        updates.push('role = ?');
        params.push(targetNormRole);
      }
    }
    if (roles !== undefined && (callerIsAdmin || callerIsSameDeptSec)) {
      let normList = Array.from(new Set((Array.isArray(roles) ? roles : [roles]).map((x: string) => normalizeRole(x))));
      if (!callerIsAdmin) {
        normList = normList.filter((r) => r === 'researcher' || r === 'dept_secretary');
        if (normList.length === 0) normList = ['researcher'];
      }
      updates.push('rolesJson = ?');
      params.push(JSON.stringify(normList));
    }
    if (lastLoginAt !== undefined) { updates.push('lastLoginAt = ?'); params.push(lastLoginAt); }

    params.push(existing.id);
    await c.env.DB.prepare(`UPDATE irUser SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();

    if (status !== undefined && (callerIsAdmin || callerIsSameDeptSec)) {
      const profile: any = await c.env.DB.prepare(
        'SELECT id FROM irResearcherProfile WHERE userId = ?'
      ).bind(existing.id).first();

      if (profile) {
        await c.env.DB.prepare(
          'UPDATE irResearcherProfile SET status = ? WHERE userId = ?'
        ).bind(status, existing.id).run();
      } else {
        await c.env.DB.prepare(`
          INSERT INTO irResearcherProfile (id, userId, department, status, orcid, scopusAuthorId)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(
          crypto.randomUUID(),
          existing.id,
          department ?? existing.department ?? 'Faculty of Medicine',
          status,
          orcid ?? existing.orcid ?? null,
          scopusAuthorId ?? existing.scopusAuthorId ?? null
        ).run();
      }
    }

    return c.json({ status: 'updated', id: existing.id, shortNameEn: computedShortName });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 4.1 Soft-Delete User Profile by ID (Admin / Same-Department Secretary ONLY)
app.delete('/api/users/profile/:id', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const ctx = authRes.context;
    const isAdmin = ctx.realActor.roles.includes('admin');
    const isSec = ctx.effectiveRole === 'dept_secretary';

    if (!isAdmin && !isSec) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบหรือเลขาภาควิชาเท่านั้นที่มีสิทธิ์ลบบัญชีผู้ใช้งาน' }, 403);
    }

    const id = c.req.param('id');
    const target: any = await c.env.DB.prepare(
      `SELECT u.id, u.email, u.role, COALESCE(u.department, p.department) as department
       FROM irUser u LEFT JOIN irResearcherProfile p ON u.id = p.userId
       WHERE u.id = ? OR LOWER(u.email) = LOWER(?) LIMIT 1`
    ).bind(id, id).first();

    if (!target) {
      return c.json({ error: 'ไม่พบบัญชีผู้ใช้ที่ต้องการลบ' }, 404);
    }

    if (String(target.email || '').trim().toLowerCase() === ctx.realActor.email) {
      return c.json({ error: 'ไม่สามารถลบบัญชีของตนเองได้' }, 400);
    }

    if (!isAdmin) {
      if (normalizeRole(target.role) === 'admin') {
        return c.json({ error: 'เลขาภาควิชาไม่สามารถลบบัญชีผู้ดูแลระบบได้' }, 403);
      }
      if (!isSameDepartmentServer(ctx.effectiveUser.department, target.department)) {
        return c.json({ error: 'เลขาภาควิชาสามารถลบได้เฉพาะบุคลากรในภาควิชาเดียวกันเท่านั้น' }, 403);
      }
    }

    await c.env.DB.prepare(`UPDATE irUser SET isDeleted = 1 WHERE id = ?`).bind(target.id).run();
    return c.json({ status: 'deleted', id: target.id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 5. Admin: Consolidate Researcher Profiles into irUser (Zero CLI Timeout)
app.post('/api/admin/consolidate-users', async (c) => {
  try {
    const { results: users } = await c.env.DB.prepare(`
      SELECT u.id, u.name, u.email, u.title, u.firstName, u.lastName, u.academicPosition,
             p.nameTh, p.titleTh, p.firstNameTh, p.lastNameTh, p.titleEn, p.firstNameEn, p.lastNameEn,
             p.shortNameEn, p.department, p.scopusAuthorId, p.orcid, p.wosResearcherId
      FROM irUser u
      LEFT JOIN irResearcherProfile p ON u.id = p.userId
    `).all();

    const THAI_TITLES = [
      'ศ.ดร.นพ.', 'ศ.ดร.พญ.', 'ศ.ดร.', 'ศ.นพ.', 'ศ.พญ.', 'ศ.',
      'รศ.ดร.นพ.', 'รศ.ดร.พญ.', 'รศ.ดร.', 'รศ.นพ.', 'รศ.พญ.', 'รศ.',
      'ผศ.ดร.นพ.', 'ผศ.ดร.พญ.', 'ผศ.ดร.', 'ผศ.นพ.', 'ผศ.พญ.', 'ผศ.',
      'อ.ดร.นพ.', 'อ.ดร.', 'อ.นพ.', 'อ.พญ.', 'อาจารย์ แพทย์หญิง', 'อาจารย์ นายแพทย์', 'อาจารย์',
      'ผู้ช่วยศาสตราจารย์ แพทย์หญิง', 'ผู้ช่วยศาสตราจารย์ นายแพทย์', 'ผู้ช่วยศาสตราจารย์ ดร.', 'ผู้ช่วยศาสตราจารย์',
      'รองศาสตราจารย์ แพทย์หญิง', 'รองศาสตราจารย์ นายแพทย์', 'รองศาสตราจารย์ ดร.', 'รองศาสตราจารย์',
      'ศาสตราจารย์ แพทย์หญิง', 'ศาสตราจารย์ นายแพทย์', 'ศาสตราจารย์ ดร.', 'ศาสตราจารย์',
      'นายแพทย์', 'แพทย์หญิง', 'นพ.', 'พญ.', 'ดร.', 'นาย', 'นางสาว', 'นาง'
    ];

    const ENG_TITLES = [
      'Assoc. Prof. Dr.', 'Asst. Prof. Dr.', 'Prof. Dr.', 'Assoc. Prof.', 'Asst. Prof.', 'Prof.',
      'Dr.', 'MD', 'Ph.D.', 'Mr.', 'Mrs.', 'Miss', 'Ms.'
    ];

    const isThai = (t: string) => /[\u0E00-\u0E7F]/.test(t || '');
    const clean = (s: any) => (s || '').toString().trim();

    const statements = [];
    const samples = [];

    for (const row of (users || [])) {
      let {
        id, name, title, academicPosition,
        nameTh, titleTh, firstNameTh, lastNameTh,
        titleEn, firstNameEn, lastNameEn, shortNameEn,
        department, scopusAuthorId, orcid, wosResearcherId
      } = row as any;

      // 1. Thai
      let finalTitleTh = clean(titleTh);
      let finalFirstNameTh = clean(firstNameTh);
      let finalLastNameTh = clean(lastNameTh);

      let rawTh = clean(nameTh);
      if (!rawTh && isThai(name)) rawTh = clean(name);

      if (rawTh) {
        for (const t of THAI_TITLES) {
          if (rawTh.startsWith(t)) {
            if (!finalTitleTh) finalTitleTh = t;
            rawTh = rawTh.slice(t.length).trim();
            break;
          }
        }
        const parts = rawTh.split(/\s+/).filter(Boolean);
        if (!finalFirstNameTh && parts.length > 0) finalFirstNameTh = parts[0];
        if (!finalLastNameTh && parts.length > 1) finalLastNameTh = parts.slice(1).join(' ');
      }

      // 2. English
      let finalTitleEn = clean(titleEn);
      let finalFirstNameEn = clean(firstNameEn);
      let finalLastNameEn = clean(lastNameEn);

      let rawEn = clean(name);
      if (!isThai(rawEn)) {
        for (const t of ENG_TITLES) {
          if (rawEn.startsWith(t)) {
            if (!finalTitleEn) finalTitleEn = t;
            rawEn = rawEn.slice(t.length).trim();
            break;
          }
        }
        const parts = rawEn.split(/\s+/).filter(Boolean);
        if (!finalFirstNameEn && parts.length > 0) finalFirstNameEn = parts[0];
        if (!finalLastNameEn && parts.length > 1) finalLastNameEn = parts.slice(1).join(' ');
      }

      // 3. Fallback titleTh
      if (!finalTitleTh) {
        if (academicPosition) {
          if (academicPosition.includes('ศาสตราจารย์')) finalTitleTh = 'ศ.';
          else if (academicPosition.includes('รองศาสตราจารย์')) finalTitleTh = 'รศ.';
          else if (academicPosition.includes('ผู้ช่วยศาสตราจารย์')) finalTitleTh = 'ผศ.';
          else if (academicPosition.includes('อาจารย์')) finalTitleTh = 'อ.';
        } else if (title) {
          finalTitleTh = title;
        }
      }

      // 4. shortNameEn: [LastName] [FirstInitial].
      let finalShortNameEn = clean(shortNameEn);
      if (!finalShortNameEn && finalLastNameEn && finalFirstNameEn) {
        finalShortNameEn = `${finalLastNameEn} ${finalFirstNameEn[0].toUpperCase()}.`;
      }

      const finalDept = clean(department) || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร';
      const finalScopus = clean(scopusAuthorId) || null;
      const finalOrcid = clean(orcid) || null;
      const finalWos = clean(wosResearcherId) || null;

      const aliases = finalShortNameEn ? [{ shortName: finalShortNameEn, type: 'primary' }] : [];

      statements.push(c.env.DB.prepare(`
        UPDATE irUser SET
          titleTh = ?,
          firstNameTh = ?,
          lastNameTh = ?,
          titleEn = ?,
          firstNameEn = ?,
          lastNameEn = ?,
          shortNameEn = ?,
          department = ?,
          scopusAuthorId = ?,
          orcid = ?,
          wosResearcherId = ?,
          aliasesJson = ?
        WHERE id = ?
      `).bind(
        finalTitleTh || null,
        finalFirstNameTh || null,
        finalLastNameTh || null,
        finalTitleEn || null,
        finalFirstNameEn || null,
        finalLastNameEn || null,
        finalShortNameEn || null,
        finalDept,
        finalScopus,
        finalOrcid,
        finalWos,
        JSON.stringify(aliases),
        id
      ));

      if (samples.length < 5 && finalShortNameEn) {
        samples.push({
          id,
          nameTh: `${finalTitleTh || ''} ${finalFirstNameTh || ''} ${finalLastNameTh || ''}`.trim(),
          nameEn: `${finalFirstNameEn || ''} ${finalLastNameEn || ''}`.trim(),
          shortNameEn: finalShortNameEn,
          department: finalDept
        });
      }
    }

    // Execute in chunks of 50 in Cloudflare D1
    const CHUNK_SIZE = 50;
    for (let i = 0; i < statements.length; i += CHUNK_SIZE) {
      const chunk = statements.slice(i, i + CHUNK_SIZE);
      await c.env.DB.batch(chunk);
    }

    return c.json({
      status: 'success',
      totalConsolidated: statements.length,
      samples
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// ==========================================
// === LINE OA MESSAGING & WEBHOOK SYSTEM ===
// ==========================================

async function sendLineReply(replyToken: string, messages: any[], token?: string) {
  if (!token) {
    console.warn('[LINE Reply] Warning: LINE_CHANNEL_ACCESS_TOKEN is not configured.');
    return false;
  }
  try {
    const res = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ replyToken, messages })
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error('[LINE Reply Failed]', res.status, errText);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[LINE Reply Error]', err);
    return false;
  }
}

async function sendLinePush(to: string, messages: any[], token?: string) {
  if (!token) {
    console.warn('[LINE Push] Warning: LINE_CHANNEL_ACCESS_TOKEN is not configured.');
    return false;
  }
  try {
    const res = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ to, messages })
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error('[LINE Push Failed]', res.status, errText);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[LINE Push Error]', err);
    return false;
  }
}

function buildLineWelcomeFlex() {
  return {
    type: 'flex',
    altText: 'ยินดีต้อนรับสู่ iRAM-U Services',
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#0f172a',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
            color: '#94a3b8',
            size: 'xs'
          },
          {
            type: 'text',
            text: 'iRAM-U Services',
            color: '#ffffff',
            size: 'xl',
            weight: 'bold',
            margin: 'xs'
          },
          {
            type: 'text',
            text: 'ระบบบริการและแจ้งเตือนเงินรางวัลวิจัย',
            color: '#38bdf8',
            size: 'xs',
            margin: 'xs'
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        spacing: 'md',
        contents: [
          {
            type: 'text',
            text: '👋 ยินดีต้อนรับอาจารย์และนักวิจัย',
            weight: 'bold',
            size: 'md',
            color: '#0f172a'
          },
          {
            type: 'text',
            text: 'เพื่อรับการแจ้งเตือนสถานะคำขอรับเงินรางวัลและค่าตีพิมพ์ผ่าน LINE แบบส่วนตัว (Private Push Notification):',
            size: 'xs',
            color: '#475569',
            wrap: true
          },
          {
            type: 'box',
            layout: 'vertical',
            backgroundColor: '#eff6ff',
            paddingAll: '14px',
            cornerRadius: '8px',
            borderColor: '#bfdbfe',
            borderWidth: '1px',
            contents: [
              {
                type: 'text',
                text: '👉 ขั้นตอนง่ายๆ เพียงข้อเดียว:',
                weight: 'bold',
                size: 'xs',
                color: '#1e40af'
              },
              {
                type: 'text',
                text: 'พิมพ์อีเมลมหาวิทยาลัยของท่าน เช่น:\nsomchaij@nu.ac.th\nส่งเข้ามาในห้องแชทนี้ได้ทันทีครับ',
                size: 'xs',
                color: '#1d4ed8',
                margin: 'xs',
                wrap: true
              }
            ]
          },
          {
            type: 'text',
            text: 'ระบบจะตรวจสอบและผูกบัญชีของท่านทันที ไม่ต้องใช้รหัสผ่านใดๆ',
            size: 'xxs',
            color: '#94a3b8',
            wrap: true
          }
        ]
      }
    }
  };
}

function buildLineLinkedFlex(userName: string, email: string, department: string) {
  return {
    type: 'flex',
    altText: '✅ ผูกบัญชี iRAM-U Services สำเร็จ',
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#064e3b',
        paddingAll: '20px',
        contents: [
          {
            type: 'text',
            text: 'iRAM-U Services • เชื่อมต่อสำเร็จ',
            color: '#a7f3d0',
            size: 'xs',
            weight: 'bold',
            letterSpacing: '1px'
          },
          {
            type: 'text',
            text: 'ผูกบัญชี LINE เรียบร้อย 🎉',
            color: '#ffffff',
            size: 'lg',
            weight: 'bold',
            margin: 'sm'
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '20px',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            contents: [
              { type: 'text', text: '🟢', size: 'xs', flex: 0 },
              { type: 'text', text: ' เชื่อมต่อข้อมูลมหาวิทยาลัยแล้ว', size: 'xs', color: '#16a34a', weight: 'bold' }
            ]
          },
          { type: 'separator' },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xs',
            contents: [
              { type: 'text', text: 'อาจารย์ / นักวิจัย', size: 'xs', color: '#64748b' },
              { type: 'text', text: userName || email, size: 'sm', weight: 'bold', color: '#1e293b', wrap: true }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xs',
            contents: [
              { type: 'text', text: 'อีเมลมหาวิทยาลัย (@nu.ac.th)', size: 'xs', color: '#64748b' },
              { type: 'text', text: email, size: 'sm', weight: 'bold', color: '#0284c7' }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xs',
            contents: [
              { type: 'text', text: 'หน่วยงาน / ภาควิชา', size: 'xs', color: '#64748b' },
              { type: 'text', text: department || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร', size: 'xs', color: '#334155', wrap: true }
            ]
          },
          { type: 'separator' },
          {
            type: 'box',
            layout: 'vertical',
            backgroundColor: '#f8fafc',
            paddingAll: '12px',
            cornerRadius: '8px',
            contents: [
              {
                type: 'text',
                text: '🔔 ระบบพร้อมส่งการแจ้งเตือน 4 ขั้นตอนสำคัญ:',
                size: 'xs',
                weight: 'bold',
                color: '#334155'
              },
              {
                type: 'text',
                text: '1. เมื่อยื่นคำขอรับรางวัล (Submitted)\n2. ผ่านการตรวจเอกสารและเกณฑ์ (Verified)\n3. คณบดีลงนามอนุมัติเบิกจ่าย (Approved)\n4. งานการเงินโอนเงินเข้าบัญชี (Transferred)',
                size: 'xxs',
                color: '#64748b',
                wrap: true,
                margin: 'xs'
              }
            ]
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'text',
            text: "พิมพ์คำว่า 'สถานะ' ได้ตลอด 24 ชม. เพื่อตรวจสอบความคืบหน้าคำขอของท่าน",
            size: 'xxs',
            color: '#94a3b8',
            align: 'center',
            wrap: true
          }
        ]
      }
    }
  };
}

function buildLineStatusFlex(email: string, apps: any[]) {
  if (!apps || apps.length === 0) {
    return {
      type: 'text',
      text: `📋 [iRAM-U Services]\nไม่พบประวัติคำขอรับเงินรางวัลภายใต้อีเมล ${email}\n\nหากท่านเพิ่งยื่นคำขอ โปรดรอระบบประมวลผล หรือตรวจสอบการสะกดอีเมลในระบบอีกครั้งครับ`
    };
  }

  const appBoxes = apps.map((app, idx) => {
    const step = app.currentStep || 1;
    let stepBadge = `ขั้นตอนที่ ${step}/12`;
    let badgeColor = '#3b82f6';
    if (step >= 11) {
      stepBadge = 'โอนเงินสำเร็จ 🎉';
      badgeColor = '#16a34a';
    } else if (step >= 7) {
      stepBadge = 'คณบดีอนุมัติแล้ว ✨';
      badgeColor = '#d97706';
    } else if (step >= 4) {
      stepBadge = 'เอกสารถูกต้อง 📄';
      badgeColor = '#6366f1';
    }

    const title = (app.articleTitle || '').length > 60
      ? (app.articleTitle || '').substring(0, 57) + '...'
      : (app.articleTitle || 'ไม่ระบุชื่อบทความ');

    const totalAmt = (app.totalClaimedAmount || 0).toLocaleString('th-TH', { maximumFractionDigits: 0 });

    return {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#f8fafc',
      paddingAll: '12px',
      cornerRadius: '8px',
      spacing: 'xs',
      margin: idx > 0 ? 'md' : 'none',
      contents: [
        {
          type: 'box',
          layout: 'horizontal',
          contents: [
            { type: 'text', text: app.trackingNo || 'IRAM', size: 'xs', weight: 'bold', color: '#1e293b' },
            { type: 'text', text: stepBadge, size: 'xxs', weight: 'bold', color: badgeColor, align: 'end' }
          ]
        },
        {
          type: 'text',
          text: title,
          size: 'xs',
          color: '#475569',
          wrap: true
        },
        {
          type: 'text',
          text: `ยอดเงินขอรับ: ฿${totalAmt}`,
          size: 'xxs',
          color: '#0369a1',
          weight: 'bold'
        }
      ]
    };
  });

  return {
    type: 'flex',
    altText: `📋 ตรวจสอบสถานะคำขอรับรางวัล (${apps.length} รายการ)`,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#1e293b',
        paddingAll: '16px',
        contents: [
          { type: 'text', text: 'iRAM-U Services', color: '#94a3b8', size: 'xs' },
          { type: 'text', text: 'สถานะคำขอรับเงินรางวัลวิจัย', color: '#ffffff', size: 'md', weight: 'bold', margin: 'xs' }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        contents: [
          {
            type: 'text',
            text: `อีเมล: ${email}`,
            size: 'xs',
            color: '#64748b',
            margin: 'none'
          },
          { type: 'separator', margin: 'sm' },
          {
            type: 'box',
            layout: 'vertical',
            margin: 'md',
            contents: appBoxes
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'text',
            text: 'สอบถามเพิ่มเติม งานบริหารงานวิจัย โทร. 055-967924',
            size: 'xxs',
            color: '#94a3b8',
            align: 'center'
          }
        ]
      }
    }
  };
}

function buildMilestoneFlex(data: {
  trackingNo: string;
  milestone: string;
  applicantName: string;
  articleTitle: string;
  totalAmount?: number;
  details?: string;
  notes?: string;
}) {
  const milestoneConfig: Record<string, { title: string; color: string; bg: string; step: string }> = {
    application_submitted: {
      title: 'ยื่นคำขอรับรางวัลสำเร็จ',
      color: '#1d4ed8',
      bg: '#1e3a8a',
      step: 'ขั้นตอนที่ 1/12 (Submitted)'
    },
    document_verified: {
      title: 'ผ่านการตรวจสอบเอกสารแล้ว',
      color: '#4338ca',
      bg: '#312e81',
      step: 'ขั้นตอนที่ 4/12 (Verified)'
    },
    dean_approved: {
      title: 'คณบดีลงนามอนุมัติแล้ว',
      color: '#b45309',
      bg: '#78350f',
      step: 'ขั้นตอนที่ 7/12 (Approved)'
    },
    payment_transferred: {
      title: 'งานการเงินโอนเงินแล้ว 🎉',
      color: '#15803d',
      bg: '#14532d',
      step: 'ขั้นตอนที่ 11/12 (Transferred)'
    }
  };

  const meta = milestoneConfig[data.milestone] || {
    title: 'อัปเดตสถานะคำขอรับรางวัล',
    color: '#0284c7',
    bg: '#0f172a',
    step: 'อัปเดตสถานะ'
  };

  const formattedAmount = (data.totalAmount || 0).toLocaleString('th-TH', { maximumFractionDigits: 0 });

  return {
    type: 'flex',
    altText: `🔔 [${data.trackingNo}] ${meta.title}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: meta.bg,
        paddingAll: '18px',
        contents: [
          { type: 'text', text: `iRAM-U Services • ${data.trackingNo}`, color: '#cbd5e1', size: 'xs', weight: 'bold' },
          { type: 'text', text: meta.title, color: '#ffffff', size: 'lg', weight: 'bold', margin: 'xs' },
          { type: 'text', text: meta.step, color: '#38bdf8', size: 'xxs', margin: 'xs' }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '18px',
        spacing: 'sm',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xxs',
            contents: [
              { type: 'text', text: 'ผู้ยื่นคำขอ', size: 'xs', color: '#64748b' },
              { type: 'text', text: data.applicantName || 'อาจารย์/นักวิจัย', size: 'sm', weight: 'bold', color: '#1e293b' }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xxs',
            contents: [
              { type: 'text', text: 'บทความวิจัย', size: 'xs', color: '#64748b' },
              { type: 'text', text: data.articleTitle || '-', size: 'xs', color: '#334155', wrap: true }
            ]
          },
          data.totalAmount ? {
            type: 'box',
            layout: 'horizontal',
            margin: 'sm',
            contents: [
              { type: 'text', text: 'ยอดเงินรวม:', size: 'xs', color: '#64748b', flex: 0 },
              { type: 'text', text: ` ฿${formattedAmount} บาท`, size: 'xs', weight: 'bold', color: '#0f766e' }
            ]
          } : { type: 'box', layout: 'vertical', contents: [] },
          data.details ? {
            type: 'box',
            layout: 'vertical',
            backgroundColor: '#f1f5f9',
            paddingAll: '10px',
            cornerRadius: '6px',
            margin: 'sm',
            contents: [
              { type: 'text', text: data.details, size: 'xxs', color: '#475569', wrap: true }
            ]
          } : { type: 'box', layout: 'vertical', contents: [] },
          data.notes ? {
            type: 'text',
            text: `💡 ${data.notes}`,
            size: 'xxs',
            color: '#64748b',
            wrap: true,
            margin: 'xs'
          } : { type: 'box', layout: 'vertical', contents: [] }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'text',
            text: 'ติดตามรายละเอียดได้ที่ระบบ iRAM Reward System',
            size: 'xxs',
            color: '#94a3b8',
            align: 'center'
          }
        ]
      }
    }
  };
}

// === LINE WEBHOOK ROUTES ===

app.get('/api/line/webhook', (c) => {
  return c.json({
    status: 'ok',
    message: 'iRAM LINE Webhook endpoint is active and listening.',
    timestamp: new Date().toISOString()
  });
});

app.post('/api/line/webhook', async (c) => {
  const token = c.env.LINE_CHANNEL_ACCESS_TOKEN || '';
  let body: any;
  try {
    body = await c.req.json();
  } catch (e) {
    return c.text('Invalid JSON', 400);
  }

  const events = body.events || [];
  for (const event of events) {
    const replyToken = event.replyToken;
    const lineUserId = event.source?.userId;

    // Event: User follows / adds bot
    if (event.type === 'follow') {
      if (replyToken) {
        await sendLineReply(replyToken, [buildLineWelcomeFlex()], token);
      }
      continue;
    }

    // Event: User sends text message
    if (event.type === 'message' && event.message?.type === 'text') {
      const text = (event.message.text || '').trim();
      const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@nu\.ac\.th/i);

      // 1. Message contains @nu.ac.th -> Auto Link Account
      if (emailMatch) {
        const email = emailMatch[0].toLowerCase().trim();

        // Check if user exists in irUser
        const existingUser: any = await c.env.DB.prepare(`
          SELECT * FROM irUser WHERE LOWER(TRIM(email)) = ?
        `).bind(email).first();

        let displayName = email;
        let dept = 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร';

        if (existingUser) {
          // Link lineUserId
          await c.env.DB.prepare(`
            UPDATE irUser 
            SET lineUserId = ?, lineLinkedAt = datetime('now'), updatedAt = datetime('now')
            WHERE id = ?
          `).bind(lineUserId, existingUser.id).run();

          const nameParts = [existingUser.titleTh, existingUser.firstNameTh, existingUser.lastNameTh].filter(Boolean);
          displayName = nameParts.length > 0 ? nameParts.join(' ') : (existingUser.name || email);
          if (existingUser.department) dept = existingUser.department;
        } else {
          // Register new user row with lineUserId
          const newId = crypto.randomUUID();
          await c.env.DB.prepare(`
            INSERT INTO irUser (id, email, name, role, lineUserId, lineLinkedAt, department, createdAt, updatedAt)
            VALUES (?, ?, ?, 'MEMBER', ?, datetime('now'), ?, datetime('now'), datetime('now'))
          `).bind(newId, email, email, lineUserId, dept).run();
        }

        if (replyToken) {
          await sendLineReply(replyToken, [buildLineLinkedFlex(displayName, email, dept)], token);
        }
        continue;
      }

      // 2. Message asks for Status
      const isStatusQuery = /(สถานะ|status|เช็ค|คำขอ|ติดตาม|เงินรางวัล)/i.test(text);
      if (isStatusQuery) {
        const linkedUser: any = await c.env.DB.prepare(`
          SELECT * FROM irUser WHERE lineUserId = ? LIMIT 1
        `).bind(lineUserId).first();

        if (linkedUser && linkedUser.email) {
          const { results: apps } = await c.env.DB.prepare(`
            SELECT trackingNo, articleTitle, status, currentStep, totalClaimedAmount, createdAt
            FROM irRewardApplication
            WHERE LOWER(TRIM(email)) = ?
            ORDER BY createdAt DESC
            LIMIT 5
          `).bind(linkedUser.email.toLowerCase().trim()).all();

          if (replyToken) {
            await sendLineReply(replyToken, [buildLineStatusFlex(linkedUser.email, apps || [])], token);
          }
        } else {
          if (replyToken) {
            await sendLineReply(replyToken, [{
              type: 'text',
              text: `⚠️ ท่านยังไม่ได้ผูกบัญชีอีเมล @nu.ac.th กับระบบ\n\nกรุณาพิมพ์ส่งอีเมลมหาวิทยาลัยของท่าน (เช่น somchaij@nu.ac.th) เข้ามาในห้องแชทนี้ เพื่อตรวจสอบสถานะคำขอครับ`
            }], token);
          }
        }
        continue;
      }

      // 3. Other messages / Help
      const linkedUser: any = await c.env.DB.prepare(`
        SELECT * FROM irUser WHERE lineUserId = ? LIMIT 1
      `).bind(lineUserId).first();

      if (replyToken) {
        if (linkedUser && linkedUser.email) {
          await sendLineReply(replyToken, [{
            type: 'text',
            text: `สวัสดีครับอาจารย์/นักวิจัย 🙏\n\nบัญชี LINE ของท่านเชื่อมต่อกับ:\n📧 ${linkedUser.email}\n\n📌 คำสั่งที่ใช้งานได้:\n• พิมพ์ 'สถานะ' เพื่อตรวจสอบความคืบหน้าคำขอเงินรางวัลล่าสุด\n• พิมพ์อีเมล @nu.ac.th ใหม่ หากต้องการเปลี่ยนอีเมลที่เชื่อมต่อ\n\n📞 ติดต่อสอบถาม: งานบริหารงานวิจัย คณะแพทยศาสตร์ โทร. 055-967924`
          }], token);
        } else {
          await sendLineReply(replyToken, [buildLineWelcomeFlex()], token);
        }
      }
    }
  }

  return c.text('OK');
});

// Endpoint to trigger push notification from backend or cron
app.post('/api/line/push-milestone', async (c) => {
  try {
    const token = c.env.LINE_CHANNEL_ACCESS_TOKEN || '';
    const body = await c.req.json();
    const { email, trackingNo, milestone, applicantName, articleTitle, totalAmount, details, notes } = body;

    if (!email && !body.lineUserId) {
      return c.json({ error: 'Missing email or lineUserId' }, 400);
    }

    let targetLineUserId = body.lineUserId;
    if (!targetLineUserId && email) {
      const user: any = await c.env.DB.prepare(`
        SELECT lineUserId FROM irUser WHERE LOWER(TRIM(email)) = ? AND lineUserId IS NOT NULL
      `).bind(email.toLowerCase().trim()).first();
      targetLineUserId = user?.lineUserId;
    }

    if (!targetLineUserId) {
      return c.json({
        status: 'skipped',
        message: `No linked LINE User ID found for email: ${email}`
      });
    }

    const flexMsg = buildMilestoneFlex({
      trackingNo: trackingNo || 'IRAM',
      milestone: milestone || 'application_submitted',
      applicantName: applicantName || 'อาจารย์/นักวิจัย',
      articleTitle: articleTitle || 'บทความวิจัย',
      totalAmount: totalAmount || 0,
      details,
      notes
    });

    const success = await sendLinePush(targetLineUserId, [flexMsg], token);

    if (success && trackingNo) {
      await c.env.DB.prepare(`
        UPDATE irRewardApplication 
        SET lineNotified = 1, lineLastSentAt = datetime('now')
        WHERE trackingNo = ?
      `).bind(trackingNo).run();
    }

    return c.json({ status: success ? 'sent' : 'failed', targetLineUserId });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// =========================================================================
// === AUDIT LOG ENDPOINTS & RETENTION ENGINE (Isolated irRewardAuditLog) ===
// =========================================================================

const REWARD_LOG_SCOPE = "(systemName = 'iram-reward-system' OR userId IS NOT NULL)";
let rewardAuditTableInitialized = false;

async function ensureAuditLogTable(db: any) {
  // 1. Dedicated isolated table for iram-reward-system (prevents contention with iram-services)
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS irRewardAuditLog (
      id TEXT PRIMARY KEY,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      systemName TEXT DEFAULT 'iram-reward-system',
      userId TEXT,
      userName TEXT,
      userRole TEXT,
      action TEXT NOT NULL,
      targetType TEXT,
      targetId TEXT,
      details TEXT,
      ipAddress TEXT,
      tableName TEXT,
      recordId TEXT,
      performedBy TEXT,
      oldData TEXT,
      newData TEXT
    )
  `).run();

  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_audit_target ON irRewardAuditLog (targetId)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_audit_ts ON irRewardAuditLog (timestamp DESC)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_reward_audit_action_ts ON irRewardAuditLog (action, timestamp DESC)').run().catch(() => {});

  if (!rewardAuditTableInitialized) {
    // One-time safe migration of existing reward logs from legacy shared irAuditLog table
    const existingCnt: any = await db.prepare('SELECT COUNT(*) as cnt FROM irRewardAuditLog').first().catch(() => ({ cnt: 0 }));
    if ((existingCnt?.cnt || 0) === 0) {
      await db.prepare(`
        INSERT OR IGNORE INTO irRewardAuditLog (
          id, timestamp, systemName, userId, userName, userRole, action,
          targetType, targetId, details, ipAddress, tableName, recordId, performedBy, oldData, newData
        )
        SELECT
          id, timestamp, 'iram-reward-system', userId, userName, userRole, action,
          targetType, targetId, details, ipAddress, tableName, recordId, performedBy, oldData, newData
        FROM irAuditLog
        WHERE ${REWARD_LOG_SCOPE}
      `).run().catch(() => {});
    }
    rewardAuditTableInitialized = true;
  }
}

// 1. Get Audit Logs with search, filters, and pagination (Admin Protected)
app.get('/api/audit-logs', async (c) => {
  try {
    const url = new URL(c.req.url);
    const scope = url.searchParams.get('scope')?.trim() || 'reward';
    const optCtx = await getOptionalRewardAuthContext(c);
    const isLegacyServicesAdmin = scope === 'all' && c.req.header('X-User-Role') === 'ADMIN';
    if (!isLegacyServicesAdmin && (!optCtx || !optCtx.realActor.roles.includes('admin'))) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่เข้าถึงประวัติการใช้งานได้' }, 403);
    }

    await ensureAuditLogTable(c.env.DB);
    const query = url.searchParams.get('q')?.trim() || '';
    const action = url.searchParams.get('action')?.trim() || '';
    const targetType = url.searchParams.get('targetType')?.trim() || '';
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 200);
    const offset = parseInt(url.searchParams.get('offset') || '0', 10);

    const targetTable = scope === 'all' ? 'irAuditLog' : 'irRewardAuditLog';
    let sql = `SELECT * FROM ${targetTable} WHERE 1=1`;
    const params: any[] = [];

    if (query) {
      sql += ' AND (targetId LIKE ? OR userName LIKE ? OR details LIKE ? OR action LIKE ?)';
      const qWildcard = `%${query}%`;
      params.push(qWildcard, qWildcard, qWildcard, qWildcard);
    }
    if (action && action !== 'all') {
      sql += ' AND action = ?';
      params.push(action);
    }
    if (targetType && targetType !== 'all') {
      sql += ' AND targetType = ?';
      params.push(targetType);
    }

    sql += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const { results } = await c.env.DB.prepare(sql).bind(...params).all();

    // Count total for pagination
    let countSql = `SELECT COUNT(*) as total FROM ${targetTable} WHERE 1=1`;
    const countParams: any[] = [];
    if (query) {
      countSql += ' AND (targetId LIKE ? OR userName LIKE ? OR details LIKE ? OR action LIKE ?)';
      const qWildcard = `%${query}%`;
      countParams.push(qWildcard, qWildcard, qWildcard, qWildcard);
    }
    if (action && action !== 'all') {
      countSql += ' AND action = ?';
      countParams.push(action);
    }
    if (targetType && targetType !== 'all') {
      countSql += ' AND targetType = ?';
      countParams.push(targetType);
    }
    const totalRow: any = await c.env.DB.prepare(countSql).bind(...countParams).first();

    return c.json({
      logs: results || [],
      total: totalRow?.total || 0,
      limit,
      offset
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 2. Create Audit Log Entry (Writes to isolated irRewardAuditLog)
app.post('/api/audit-logs', async (c) => {
  try {
    await ensureAuditLogTable(c.env.DB);
    const body = await c.req.json();
    const {
      userId,
      userName,
      userRole,
      action,
      targetType = 'GENERAL',
      targetId = '',
      details = ''
    } = body;

    if (!action || !userId) {
      return c.json({ error: 'Missing action or userId' }, 400);
    }

    const id = `audit-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || '127.0.0.1';
    const detailStr = typeof details === 'object' ? JSON.stringify(details) : String(details);

    await c.env.DB.prepare(`
      INSERT INTO irRewardAuditLog (
        id, systemName, userId, userName, userRole, action, targetType, targetId, details, ipAddress,
        tableName, recordId, performedBy, newData, timestamp
      )
      VALUES (?, 'iram-reward-system', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).bind(
      id,
      userId,
      userName || 'ผู้ใช้งาน',
      userRole || 'researcher',
      action,
      targetType,
      targetId,
      detailStr,
      ipAddress,
      targetType,
      targetId,
      userName || userId,
      detailStr
    ).run();

    return c.json({ status: 'recorded', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 3. Check 24-Month Retention Status (irRewardAuditLog)
app.get('/api/audit-logs/check-retention', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    if (!optCtx || !optCtx.realActor.roles.includes('admin')) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้น' }, 403);
    }
    await ensureAuditLogTable(c.env.DB);
    const twoYearsAgo = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();

    const countRow: any = await c.env.DB.prepare(`
      SELECT COUNT(*) as expiredCount, MIN(timestamp) as oldestTimestamp
      FROM irRewardAuditLog 
      WHERE timestamp < ?
    `).bind(twoYearsAgo).first();

    const totalRow: any = await c.env.DB.prepare(`
      SELECT COUNT(*) as totalCount FROM irRewardAuditLog
    `).first();

    return c.json({
      expiredCount: countRow?.expiredCount || 0,
      oldestTimestamp: countRow?.oldestTimestamp || null,
      totalCount: totalRow?.totalCount || 0,
      cutoffDate: twoYearsAgo.split('T')[0],
      retentionDays: 730,
      table: 'irRewardAuditLog',
      scope: 'iram-reward-system'
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 4. Download / Backup Logs Older Than 24 Months (irRewardAuditLog, CSV with UTF-8 BOM)
app.get('/api/audit-logs/backup-24m', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    if (!optCtx || !optCtx.realActor.roles.includes('admin')) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้น' }, 403);
    }
    await ensureAuditLogTable(c.env.DB);
    const twoYearsAgo = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();

    const { results } = await c.env.DB.prepare(`
      SELECT * FROM irRewardAuditLog 
      WHERE timestamp < ?
      ORDER BY timestamp ASC
    `).bind(twoYearsAgo).all();

    const rows = results || [];

    const headers = ['ลำดับ', 'รหัส Log', 'วัน-เวลา', 'รหัสผู้ใช้', 'ชื่อผู้ดำเนินการ', 'บทบาท', 'กิจกรรม (Action)', 'ประเภทข้อมูล', 'เลขที่อ้างอิง/เป้าหมาย', 'รายละเอียด', 'IP Address'];
    const csvLines = [headers.join(',')];

    rows.forEach((r: any, idx: number) => {
      const escape = (val: any) => `"${String(val || '').replace(/"/g, '""')}"`;
      csvLines.push([
        idx + 1,
        escape(r.id),
        escape(r.timestamp),
        escape(r.userId),
        escape(r.userName),
        escape(r.userRole),
        escape(r.action),
        escape(r.targetType),
        escape(r.targetId),
        escape(r.details),
        escape(r.ipAddress)
      ].join(','));
    });

    const csvContent = '\uFEFF' + csvLines.join('\r\n');
    const filename = `iram_audit_log_archive_prior_24months_${new Date().toISOString().split('T')[0]}.csv`;

    return new Response(csvContent, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      }
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 5. Purge Logs Older Than 24 Months (irRewardAuditLog + Batch Delete LIMIT 500)
app.post('/api/audit-logs/purge-24m', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    if (!optCtx || !optCtx.realActor.roles.includes('admin')) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้นที่มีสิทธิ์ล้างข้อมูล Log เก่า' }, 403);
    }
    await ensureAuditLogTable(c.env.DB);
    const body = await c.req.json();
    const { confirmed, confirmedBy, confirmedRole } = body;

    if (!confirmed) {
      return c.json({ error: 'กรุณายืนยันการสำรองข้อมูล (confirmed=true) ก่อนสั่งล้างข้อมูลเก่า' }, 400);
    }

    const twoYearsAgo = new Date(Date.now() - 730 * 24 * 60 * 60 * 1000).toISOString();
    const BATCH_LIMIT = 500;
    let purgedCount = 0;

    while (true) {
      const delRes: any = await c.env.DB.prepare(`
        DELETE FROM irRewardAuditLog
        WHERE id IN (
          SELECT id FROM irRewardAuditLog
          WHERE timestamp < ?
          ORDER BY timestamp ASC
          LIMIT ${BATCH_LIMIT}
        )
      `).bind(twoYearsAgo).run();

      const changes = delRes?.meta?.changes || 0;
      purgedCount += changes;
      if (changes < BATCH_LIMIT) break;
    }

    const logId = `audit-purge-${Date.now()}`;
    const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || '127.0.0.1';
    const purgeDetails = `ล้างข้อมูล Log ระบบเงินรางวัล (irRewardAuditLog) ที่เก่าเกิน 24 เดือน (ก่อนวันที่ ${twoYearsAgo.split('T')[0]}) จำนวน ${purgedCount} รายการ สำเร็จ (Batch LIMIT 500)`;
    await c.env.DB.prepare(`
      INSERT INTO irRewardAuditLog (
        id, systemName, userId, userName, userRole, action, targetType, targetId, details, ipAddress,
        tableName, recordId, performedBy, newData, timestamp
      )
      VALUES (?, 'iram-reward-system', ?, ?, ?, 'PURGE_EXPIRED_LOGS', 'SYSTEM', 'irRewardAuditLog', ?, ?, 'SYSTEM', 'irRewardAuditLog', ?, ?, datetime('now'))
    `).bind(
      logId,
      confirmedBy || 'admin',
      confirmedBy || 'ผู้ดูแลระบบ',
      confirmedRole || 'admin',
      purgeDetails,
      ipAddress,
      confirmedBy || 'ผู้ดูแลระบบ',
      purgeDetails
    ).run();

    return c.json({
      status: 'purged',
      purgedCount,
      batchLimit: BATCH_LIMIT,
      table: 'irRewardAuditLog',
      scope: 'iram-reward-system',
      cutoffDate: twoYearsAgo.split('T')[0]
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 6. Manual Full Export of All Audit Logs (irRewardAuditLog)
app.get('/api/audit-logs/export-all', async (c) => {
  try {
    const optCtx = await getOptionalRewardAuthContext(c);
    if (!optCtx || !optCtx.realActor.roles.includes('admin')) {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบ (Admin) เท่านั้น' }, 403);
    }
    await ensureAuditLogTable(c.env.DB);
    const { results } = await c.env.DB.prepare(`
      SELECT * FROM irRewardAuditLog ORDER BY timestamp DESC
    `).all();
    const rows = results || [];

    const headers = ['ลำดับ', 'รหัส Log', 'วัน-เวลา', 'รหัสผู้ใช้', 'ชื่อผู้ดำเนินการ', 'บทบาท', 'กิจกรรม (Action)', 'ประเภทข้อมูล', 'เลขที่อ้างอิง/เป้าหมาย', 'รายละเอียด', 'IP Address'];
    const csvLines = [headers.join(',')];

    rows.forEach((r: any, idx: number) => {
      const escape = (val: any) => `"${String(val || '').replace(/"/g, '""')}"`;
      csvLines.push([
        idx + 1,
        escape(r.id),
        escape(r.timestamp),
        escape(r.userId),
        escape(r.userName),
        escape(r.userRole),
        escape(r.action),
        escape(r.targetType),
        escape(r.targetId),
        escape(r.details),
        escape(r.ipAddress)
      ].join(','));
    });

    const csvContent = '\uFEFF' + csvLines.join('\r\n');
    const filename = `iram_all_audit_logs_${new Date().toISOString().split('T')[0]}.csv`;

    return new Response(csvContent, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      }
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// =========================================================================
// === DRI NU DISBURSEMENT TRACKING ENDPOINTS (irNuDisbursement) ===
// =========================================================================

async function ensureNuDisbursementTable(db: any) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS irNuDisbursement (
      id TEXT PRIMARY KEY,
      researcherName TEXT NOT NULL,
      articleTitle TEXT NOT NULL,
      department TEXT,
      submissionDate TEXT,
      claimType TEXT,
      status TEXT,
      approvedDate TEXT,
      paymentDate TEXT,
      rewardAmount REAL DEFAULT 0,
      pageChargeAmount REAL DEFAULT 0,
      totalAmount REAL DEFAULT 0,
      fiscalYear INTEGER,
      matchedFacultyTrackingNo TEXT,
      facultyTrackingNo TEXT,
      facultyStatus TEXT,
      disbursementVoucherNo TEXT,
      facultyPaymentDate TEXT,
      facultyRewardAmount REAL DEFAULT 0,
      facultyPageChargeAmount REAL DEFAULT 0,
      facultyTotalAmount REAL DEFAULT 0,
      nuDisbursementVoucherNo TEXT,
      isNuPaidConfirmed INTEGER DEFAULT 0,
      fileDownloadUrl TEXT,
      notes TEXT,
      createdAt TEXT,
      updatedAt TEXT
    )
  `).run();
  await db.prepare('ALTER TABLE irNuDisbursement ADD COLUMN researcherUserId TEXT').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_nu_disb_fy ON irNuDisbursement (fiscalYear)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_nu_disb_tracking ON irNuDisbursement (matchedFacultyTrackingNo)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_nu_disb_subdate ON irNuDisbursement (submissionDate DESC)').run().catch(() => {});
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_nu_disb_user_id ON irNuDisbursement (researcherUserId)').run().catch(() => {});
}

function normalizeNuArticleKeyServer(title?: string | null): string {
  if (!title) return '';
  return String(title)
    .toLowerCase()
    .replace(/[^a-z0-9\u0E00-\u0E7F]/g, '');
}

function normalizeNuTrackingKeyServer(trackingNo?: string | null): string {
  if (!trackingNo) return '';
  return String(trackingNo).trim().toUpperCase();
}

function getNuStatusRankServer(status?: string | null, isNuPaidConfirmed?: boolean | number | null): number {
  const s = String(status || '').trim();
  if (Boolean(isNuPaidConfirmed) || s.includes('จ่ายเงินแล้ว')) return 5;
  if (s.includes('ส่งการเงินรวมศูนย์')) return 4;
  if (s.includes('อนุมัติแล้ว')) return 3;
  if (s.includes('จัดส่งเอกสาร') || s.includes('เข้าระบบ') || s.includes('อยู่ระหว่าง')) return 2;
  if (s.includes('ไม่อนุมัติ')) return 1;
  return 0;
}

function isSameNuIdentityServer(a: any, b: any): boolean {
  if (a?.id && b?.id && String(a.id) === String(b.id)) return true;

  const fyA = Number(a?.fiscalYear) || 2570;
  const fyB = Number(b?.fiscalYear) || 2570;
  if (fyA !== fyB) return false;

  // Only match via matchedFacultyTrackingNo when present (or fallback to facultyTrackingNo if matchedFacultyTrackingNo is empty)
  const trackA = normalizeNuTrackingKeyServer(a?.matchedFacultyTrackingNo || a?.facultyTrackingNo);
  const trackB = normalizeNuTrackingKeyServer(b?.matchedFacultyTrackingNo || b?.facultyTrackingNo);
  if (trackA && trackB && trackA === trackB) {
    return true;
  }

  const titleA = normalizeNuArticleKeyServer(a?.articleTitle);
  const titleB = normalizeNuArticleKeyServer(b?.articleTitle);
  if (titleA.length >= 12 && titleA === titleB) {
    return true;
  }

  return false;
}

function pickEarliestIsoDateServer(dateA?: string | null, dateB?: string | null): string {
  const cleanA = String(dateA || '').trim();
  const cleanB = String(dateB || '').trim();
  const validA = /^\d{4}-\d{2}-\d{2}$/.test(cleanA);
  const validB = /^\d{4}-\d{2}-\d{2}$/.test(cleanB);
  if (validA && validB) return cleanA <= cleanB ? cleanA : cleanB;
  if (validA) return cleanA;
  if (validB) return cleanB;
  return cleanA || cleanB || '';
}

function pickCanonicalNuIdServer(idA: string, idB: string): string {
  const isAutoA = idA.startsWith('nu-auto-') || idA.startsWith('nu-import-');
  const isAutoB = idB.startsWith('nu-auto-') || idB.startsWith('nu-import-');
  if (!isAutoA && isAutoB) return idA;
  if (isAutoA && !isAutoB) return idB;
  return idA <= idB ? idA : idB;
}

function mergeDuplicateNuRowsServer(first: any, second: any): any {
  const rank1 = getNuStatusRankServer(first.status, first.isNuPaidConfirmed);
  const rank2 = getNuStatusRankServer(second.status, second.isNuPaidConfirmed);

  const primary =
    rank2 > rank1 || (rank2 === rank1 && String(second.updatedAt || '') > String(first.updatedAt || ''))
      ? second
      : first;
  const secondary = primary === first ? second : first;

  const rewardAmount = Math.max(Number(primary.rewardAmount) || 0, Number(secondary.rewardAmount) || 0);
  const pageChargeAmount = Math.max(Number(primary.pageChargeAmount) || 0, Number(secondary.pageChargeAmount) || 0);
  const calcSum = rewardAmount + pageChargeAmount;
  const totalAmount =
    calcSum > 0 ? calcSum : Math.max(Number(primary.totalAmount) || 0, Number(secondary.totalAmount) || 0);

  const facultyRewardAmount = Math.max(
    Number(primary.facultyRewardAmount) || 0,
    Number(secondary.facultyRewardAmount) || 0
  );
  const facultyPageChargeAmount = Math.max(
    Number(primary.facultyPageChargeAmount) || 0,
    Number(secondary.facultyPageChargeAmount) || 0
  );
  const calcFacSum = facultyRewardAmount + facultyPageChargeAmount;
  const facultyTotalAmount =
    calcFacSum > 0
      ? calcFacSum
      : Math.max(Number(primary.facultyTotalAmount) || 0, Number(secondary.facultyTotalAmount) || 0);

  const mergedNotes =
    primary.notes && secondary.notes && primary.notes !== secondary.notes
      ? `${primary.notes} | ${secondary.notes}`
      : primary.notes || secondary.notes || null;

  const isPaid =
    Boolean(primary.isNuPaidConfirmed) ||
    Boolean(secondary.isNuPaidConfirmed) ||
    String(primary.status || '').includes('จ่ายเงินแล้ว');

  const nowDate = new Date().toISOString().split('T')[0];

  return {
    ...secondary,
    ...primary,
    id: pickCanonicalNuIdServer(String(first.id), String(second.id)),
    researcherUserId: primary.researcherUserId || secondary.researcherUserId || null,
    researcherName: primary.researcherName || secondary.researcherName || '',
    articleTitle:
      String(primary.articleTitle || '').length >= String(secondary.articleTitle || '').length
        ? primary.articleTitle
        : secondary.articleTitle,
    department: primary.department || secondary.department || 'คณะแพทยศาสตร์',
    submissionDate: pickEarliestIsoDateServer(first.submissionDate, second.submissionDate),
    claimType: primary.claimType || secondary.claimType || 'รางวัลการตีพิมพ์และ Page Charge',
    status: primary.status || secondary.status || 'อยู่ระหว่างการจัดส่งเอกสาร',
    approvedDate: primary.approvedDate || secondary.approvedDate || null,
    paymentDate: primary.paymentDate || secondary.paymentDate || null,
    rewardAmount,
    pageChargeAmount,
    totalAmount,
    fiscalYear: Number(primary.fiscalYear || secondary.fiscalYear) || 2570,
    matchedFacultyTrackingNo: primary.matchedFacultyTrackingNo || secondary.matchedFacultyTrackingNo || null,
    facultyTrackingNo: primary.facultyTrackingNo || secondary.facultyTrackingNo || null,
    facultyStatus:
      primary.facultyStatus === 'paid' || secondary.facultyStatus === 'paid'
        ? 'paid'
        : primary.facultyStatus || secondary.facultyStatus || null,
    disbursementVoucherNo: primary.disbursementVoucherNo || secondary.disbursementVoucherNo || null,
    facultyPaymentDate: primary.facultyPaymentDate || secondary.facultyPaymentDate || null,
    facultyRewardAmount,
    facultyPageChargeAmount,
    facultyTotalAmount,
    nuDisbursementVoucherNo: primary.nuDisbursementVoucherNo || secondary.nuDisbursementVoucherNo || null,
    isNuPaidConfirmed: isPaid ? 1 : 0,
    fileDownloadUrl: primary.fileDownloadUrl || secondary.fileDownloadUrl || null,
    notes: mergedNotes,
    createdAt: pickEarliestIsoDateServer(first.createdAt, second.createdAt) || nowDate,
    updatedAt: nowDate,
  };
}

// 1. Get all NU Disbursement Records (Authenticated @nu.ac.th users only)
app.get('/api/nu-disbursements', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    await ensureNuDisbursementTable(c.env.DB);
    const { results } = await c.env.DB.prepare(
      'SELECT * FROM irNuDisbursement ORDER BY submissionDate DESC, createdAt DESC'
    ).all();

    const parsed = (results || []).map((r: any) => ({
      ...r,
      isNuPaidConfirmed: Boolean(r.isNuPaidConfirmed),
      rewardAmount: Number(r.rewardAmount) || 0,
      pageChargeAmount: Number(r.pageChargeAmount) || 0,
      totalAmount: Number(r.totalAmount) || 0,
      facultyRewardAmount: r.facultyRewardAmount !== null ? Number(r.facultyRewardAmount) : undefined,
      facultyPageChargeAmount: r.facultyPageChargeAmount !== null ? Number(r.facultyPageChargeAmount) : undefined,
      facultyTotalAmount: r.facultyTotalAmount !== null ? Number(r.facultyTotalAmount) : undefined,
    }));

    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    return c.json(parsed);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 1.5 Smart-Merge & Deduplicate Same-Fiscal-Year Duplicate NU Disbursement Rows (Staff / Admin ONLY)
app.post('/api/nu-disbursements/deduplicate', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const role = authRes.context.effectiveRole;
    if (role !== 'admin' && role !== 'coordinator') {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบหรือเจ้าหน้าที่งานวิจัยเท่านั้นที่มีสิทธิ์ยุบรวมรายการซ้ำ' }, 403);
    }

    await ensureNuDisbursementTable(c.env.DB);
    const { results } = await c.env.DB.prepare(
      'SELECT * FROM irNuDisbursement ORDER BY submissionDate ASC, createdAt ASC'
    ).all();
    const allRows: any[] = results || [];

    const groups: any[][] = [];
    for (const row of allRows) {
      const matchedGroup = groups.find((g) => isSameNuIdentityServer(g[0], row));
      if (matchedGroup) {
        matchedGroup.push(row);
      } else {
        groups.push([row]);
      }
    }

    const dupGroups = groups.filter((g) => g.length > 1);
    if (dupGroups.length === 0) {
      return c.json({
        status: 'already_clean',
        mergedGroups: 0,
        deletedCount: 0,
        deletedIds: [],
        totalBefore: allRows.length,
        totalAfter: allRows.length,
      });
    }

    const batchStatements: any[] = [];
    const deletedIds: string[] = [];

    const upsertSql = `
      INSERT OR REPLACE INTO irNuDisbursement (
        id, researcherUserId, researcherName, articleTitle, department, submissionDate, claimType, status,
        approvedDate, paymentDate, rewardAmount, pageChargeAmount, totalAmount, fiscalYear,
        matchedFacultyTrackingNo, facultyTrackingNo, facultyStatus, disbursementVoucherNo,
        facultyPaymentDate, facultyRewardAmount, facultyPageChargeAmount, facultyTotalAmount,
        nuDisbursementVoucherNo, isNuPaidConfirmed, fileDownloadUrl, notes, createdAt, updatedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (const group of dupGroups) {
      const merged = group.reduce((acc, item) => mergeDuplicateNuRowsServer(acc, item));
      batchStatements.push(
        c.env.DB.prepare(upsertSql).bind(
          String(merged.id),
          merged.researcherUserId || null,
          String(merged.researcherName || ''),
          String(merged.articleTitle || ''),
          merged.department || 'คณะแพทยศาสตร์',
          merged.submissionDate || '',
          merged.claimType || 'รางวัลการตีพิมพ์และ Page Charge',
          merged.status || 'อยู่ระหว่างการจัดส่งเอกสาร',
          merged.approvedDate || null,
          merged.paymentDate || null,
          Number(merged.rewardAmount) || 0,
          Number(merged.pageChargeAmount) || 0,
          Number(merged.totalAmount) || 0,
          Number(merged.fiscalYear) || 2570,
          merged.matchedFacultyTrackingNo || null,
          merged.facultyTrackingNo || null,
          merged.facultyStatus || null,
          merged.disbursementVoucherNo || null,
          merged.facultyPaymentDate || null,
          merged.facultyRewardAmount !== null && merged.facultyRewardAmount !== undefined ? Number(merged.facultyRewardAmount) : null,
          merged.facultyPageChargeAmount !== null && merged.facultyPageChargeAmount !== undefined ? Number(merged.facultyPageChargeAmount) : null,
          merged.facultyTotalAmount !== null && merged.facultyTotalAmount !== undefined ? Number(merged.facultyTotalAmount) : null,
          merged.nuDisbursementVoucherNo || null,
          merged.isNuPaidConfirmed ? 1 : 0,
          merged.fileDownloadUrl || null,
          merged.notes || null,
          merged.createdAt,
          merged.updatedAt
        )
      );

      for (const row of group) {
        if (String(row.id) !== String(merged.id)) {
          deletedIds.push(String(row.id));
          batchStatements.push(
            c.env.DB.prepare('DELETE FROM irNuDisbursement WHERE id = ?').bind(String(row.id))
          );
        }
      }
    }

    for (let i = 0; i < batchStatements.length; i += 50) {
      await c.env.DB.batch(batchStatements.slice(i, i + 50));
    }

    return c.json({
      status: 'deduplicated',
      mergedGroups: dupGroups.length,
      deletedCount: deletedIds.length,
      deletedIds,
      totalBefore: allRows.length,
      totalAfter: allRows.length - deletedIds.length,
    });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 2. Upsert single or bulk NU Disbursement Records with Server-Side Deduplication Guard (Staff / Admin ONLY after initial seed)
app.post('/api/nu-disbursements', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    await ensureNuDisbursementTable(c.env.DB);

    const role = authRes.context.effectiveRole;
    const isStaffAllowed = role === 'admin' || role === 'coordinator' || role === 'finance';
    if (!isStaffAllowed) {
      const existingCount: any = await c.env.DB.prepare('SELECT COUNT(*) as cnt FROM irNuDisbursement').first();
      if ((existingCount?.cnt || 0) > 0) {
        return c.json({ error: 'เฉพาะเจ้าหน้าที่งานวิจัย งานการเงิน หรือผู้ดูแลระบบเท่านั้นที่มีสิทธิ์นำเข้าข้อมูลเบิกจ่าย มน.' }, 403);
      }
    }
    const body = await c.req.json();
    const records: any[] = Array.isArray(body)
      ? body
      : Array.isArray(body?.records)
      ? body.records
      : [body];

    const valid = records.filter((r) => r && r.id && r.articleTitle);
    if (valid.length === 0) {
      return c.json({ error: 'No valid disbursement records provided' }, 400);
    }

    // 1. Deduplicate incoming payload itself
    const dedupedIncoming: any[] = [];
    for (const r of valid) {
      const idx = dedupedIncoming.findIndex((item) => isSameNuIdentityServer(item, r));
      if (idx >= 0) {
        dedupedIncoming[idx] = mergeDuplicateNuRowsServer(dedupedIncoming[idx], r);
      } else {
        dedupedIncoming.push(r);
      }
    }

    // 2. Match against existing D1 rows so re-imports or cross-browser saves reuse existing IDs instead of duplicating
    const { results: existingRows } = await c.env.DB.prepare(
      'SELECT id, researcherUserId, fiscalYear, matchedFacultyTrackingNo, facultyTrackingNo, articleTitle, submissionDate, createdAt FROM irNuDisbursement'
    ).all();
    const existingList: any[] = existingRows || [];

    const nowDate = new Date().toISOString().split('T')[0];
    const stmt = c.env.DB.prepare(`
      INSERT OR REPLACE INTO irNuDisbursement (
        id, researcherUserId, researcherName, articleTitle, department, submissionDate, claimType, status,
        approvedDate, paymentDate, rewardAmount, pageChargeAmount, totalAmount, fiscalYear,
        matchedFacultyTrackingNo, facultyTrackingNo, facultyStatus, disbursementVoucherNo,
        facultyPaymentDate, facultyRewardAmount, facultyPageChargeAmount, facultyTotalAmount,
        nuDisbursementVoucherNo, isNuPaidConfirmed, fileDownloadUrl, notes, createdAt, updatedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const stmts = dedupedIncoming.map((r) => {
      const matchedExisting = existingList.find((ex) => isSameNuIdentityServer(ex, r));
      const targetId = matchedExisting ? String(matchedExisting.id) : String(r.id);
      const targetResearcherUserId = r.researcherUserId || matchedExisting?.researcherUserId || null;
      const targetCreatedAt = matchedExisting?.createdAt || r.createdAt || nowDate;

      return stmt.bind(
        targetId,
        targetResearcherUserId,
        String(r.researcherName || ''),
        String(r.articleTitle || ''),
        r.department || 'คณะแพทยศาสตร์',
        r.submissionDate || matchedExisting?.submissionDate || '',
        r.claimType || 'รางวัลการตีพิมพ์',
        r.status || 'อยู่ระหว่างการจัดส่งเอกสาร',
        r.approvedDate || null,
        r.paymentDate || null,
        Number(r.rewardAmount) || 0,
        Number(r.pageChargeAmount) || 0,
        Number(r.totalAmount) || 0,
        r.fiscalYear ? Number(r.fiscalYear) : 2570,
        r.matchedFacultyTrackingNo || null,
        r.facultyTrackingNo || null,
        r.facultyStatus || null,
        r.disbursementVoucherNo || null,
        r.facultyPaymentDate || null,
        r.facultyRewardAmount !== undefined && r.facultyRewardAmount !== null ? Number(r.facultyRewardAmount) : null,
        r.facultyPageChargeAmount !== undefined && r.facultyPageChargeAmount !== null ? Number(r.facultyPageChargeAmount) : null,
        r.facultyTotalAmount !== undefined && r.facultyTotalAmount !== null ? Number(r.facultyTotalAmount) : null,
        r.nuDisbursementVoucherNo || null,
        r.isNuPaidConfirmed ? 1 : 0,
        r.fileDownloadUrl || null,
        r.notes || null,
        targetCreatedAt,
        r.updatedAt || nowDate
      );
    });

    // Execute in chunks of 50 to stay well within D1 batch limits
    for (let i = 0; i < stmts.length; i += 50) {
      await c.env.DB.batch(stmts.slice(i, i + 50));
    }

    return c.json({ status: 'synced', count: dedupedIncoming.length });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 3. Update single NU Disbursement Record by ID with Duplicate Guard
app.put('/api/nu-disbursements/:id', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const role = authRes.context.effectiveRole;
    const id = c.req.param('id');
    const r = await c.req.json();

    const isSameDeptSec =
      role === 'dept_secretary' &&
      isSameDepartmentServer(authRes.context.effectiveUser.department, r.department);
    if (role !== 'admin' && role !== 'coordinator' && role !== 'finance' && !isSameDeptSec) {
      return c.json({ error: 'เฉพาะเจ้าหน้าที่งานวิจัย งานการเงิน เลขาภาควิชา หรือผู้ดูแลระบบเท่านั้นที่มีสิทธิ์แก้ไขข้อมูลเบิกจ่าย มน.' }, 403);
    }

    await ensureNuDisbursementTable(c.env.DB);
    const nowDate = new Date().toISOString().split('T')[0];

    // Check if an existing row already represents this same claim in the same fiscal year
    const { results: candidateRows } = await c.env.DB.prepare(
      'SELECT id, researcherUserId, fiscalYear, matchedFacultyTrackingNo, facultyTrackingNo, articleTitle, createdAt FROM irNuDisbursement WHERE id = ? OR fiscalYear = ?'
    ).bind(id, r.fiscalYear ? Number(r.fiscalYear) : 2570).all();

    const exactRow = (candidateRows || []).find((row: any) => String(row.id) === id) as any;
    const identityRow = (candidateRows || []).find((row: any) => isSameNuIdentityServer(row, { ...r, id })) as any;
    const targetRow = exactRow || identityRow;
    const targetId = targetRow ? String(targetRow.id) : id;

    await c.env.DB.prepare(`
      INSERT OR REPLACE INTO irNuDisbursement (
        id, researcherUserId, researcherName, articleTitle, department, submissionDate, claimType, status,
        approvedDate, paymentDate, rewardAmount, pageChargeAmount, totalAmount, fiscalYear,
        matchedFacultyTrackingNo, facultyTrackingNo, facultyStatus, disbursementVoucherNo,
        facultyPaymentDate, facultyRewardAmount, facultyPageChargeAmount, facultyTotalAmount,
        nuDisbursementVoucherNo, isNuPaidConfirmed, fileDownloadUrl, notes, createdAt, updatedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      targetId,
      r.researcherUserId || targetRow?.researcherUserId || null,
      String(r.researcherName || ''),
      String(r.articleTitle || ''),
      r.department || 'คณะแพทยศาสตร์',
      r.submissionDate || '',
      r.claimType || 'รางวัลการตีพิมพ์',
      r.status || 'อยู่ระหว่างการจัดส่งเอกสาร',
      r.approvedDate || null,
      r.paymentDate || null,
      Number(r.rewardAmount) || 0,
      Number(r.pageChargeAmount) || 0,
      Number(r.totalAmount) || 0,
      r.fiscalYear ? Number(r.fiscalYear) : 2570,
      r.matchedFacultyTrackingNo || null,
      r.facultyTrackingNo || null,
      r.facultyStatus || null,
      r.disbursementVoucherNo || null,
      r.facultyPaymentDate || null,
      r.facultyRewardAmount !== undefined && r.facultyRewardAmount !== null ? Number(r.facultyRewardAmount) : null,
      r.facultyPageChargeAmount !== undefined && r.facultyPageChargeAmount !== null ? Number(r.facultyPageChargeAmount) : null,
      r.facultyTotalAmount !== undefined && r.facultyTotalAmount !== null ? Number(r.facultyTotalAmount) : null,
      r.nuDisbursementVoucherNo || null,
      r.isNuPaidConfirmed ? 1 : 0,
      r.fileDownloadUrl || null,
      r.notes || null,
      targetRow?.createdAt || r.createdAt || nowDate,
      nowDate
    ).run();

    // Clean up any other duplicate row of the same identity if both existed prior to edit
    if (exactRow && identityRow && String(exactRow.id) !== String(identityRow.id)) {
      const strayId = String(exactRow.id) === targetId ? String(identityRow.id) : String(exactRow.id);
      await c.env.DB.prepare('DELETE FROM irNuDisbursement WHERE id = ?').bind(strayId).run().catch(() => {});
    }

    return c.json({ status: 'updated', id: targetId });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

// 4. Delete single NU Disbursement Record by ID (Admin / Coordinator ONLY)
app.delete('/api/nu-disbursements/:id', async (c) => {
  try {
    const authRes = await getRewardAuth(c);
    if (!authRes.authenticated) {
      return c.json({ error: authRes.error }, authRes.status);
    }
    const role = authRes.context.effectiveRole;
    if (role !== 'admin' && role !== 'coordinator') {
      return c.json({ error: 'เฉพาะผู้ดูแลระบบหรือเจ้าหน้าที่งานวิจัยเท่านั้นที่มีสิทธิ์ลบรายการเบิกจ่าย มน.' }, 403);
    }
    await ensureNuDisbursementTable(c.env.DB);
    const id = c.req.param('id');
    await c.env.DB.prepare('DELETE FROM irNuDisbursement WHERE id = ?').bind(id).run();
    return c.json({ status: 'deleted', id });
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

export default app;
