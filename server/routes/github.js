const express = require('express');
const router = express.Router();
const db = require('../db');
const authMiddleware = require('../middleware/authMiddleware');
const { Octokit } = require('@octokit/rest');
const simpleGit = require('simple-git');
const multer = require('multer');
const admZip = require('adm-zip');
const path = require('path');
const fs = require('fs');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const upload = multer({ dest: 'uploads/' });

// POST /github/connect - Store GitHub token (In a real app, this would be the OAuth callback)
router.post('/connect', authMiddleware, (req, res) => {
    const { githubUsername, accessToken } = req.body;
    const userId = req.user.id;

    if (!githubUsername || !accessToken) {
        return res.status(400).json({ message: 'Missing GitHub details' });
    }

    db.run(
        'INSERT OR REPLACE INTO github_integrations (userId, githubUsername, accessToken) VALUES (?, ?, ?)',
        [userId, githubUsername, accessToken],
        (err) => {
            if (err) return res.status(500).json({ message: 'Database error' });
            res.json({ message: 'GitHub connected successfully', githubUsername });
        }
    );
});

// GET /github/status - Check if GitHub is connected
router.get('/status', authMiddleware, (req, res) => {
    db.get('SELECT githubUsername FROM github_integrations WHERE userId = ?', [req.user.id], (err, row) => {
        if (err) return res.status(500).json({ message: 'Database error' });
        res.json({ connected: !!row, githubUsername: row ? row.githubUsername : null });
    });
});

// POST /github/upload-project - Upload ZIP, extract, and analyze
router.post('/upload-project', authMiddleware, upload.single('projectZip'), async (req, res) => {
    const userId = req.user.id;
    const { repoName } = req.body;
    const file = req.file;

    if (!file) return res.status(400).json({ message: 'No file uploaded' });

    const zip = new admZip(file.path);
    const extractPath = path.join(__dirname, '../uploads', `project_${userId}_${Date.now()}`);
    zip.extractAllTo(extractPath, true);

    // List files to help AI understand structure
    const files = fs.readdirSync(extractPath);
    const structure = files.join(', ');

    const analysisPrompt = `Analyze this project structure and files to generate a professional README.md and .gitignore.
    Repo Name: ${repoName}
    Files: ${structure}

    Return a JSON object:
    {
        "readme": "string (markdown content)",
        "gitignore": "string (content)",
        "techStack": ["string"],
        "description": "string"
    }
    
    Return ONLY JSON.`;

    try {
        const model = genAI.getGenerativeModel({ model: "gemini-flash-latest" });
        const result = await model.generateContent(analysisPrompt);
        const response = await result.response;
        const text = response.text();
        const cleanJson = text.replace(/```json|```/g, "").trim();
        const projectInfo = JSON.parse(cleanJson);

        // Store temporary project info in memory or DB? Let's send to frontend to review
        res.json({ 
            tempPath: extractPath,
            repoName,
            ...projectInfo
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Project analysis failed' });
    }
});

// POST /github/publish - Create repo and push code
router.post('/publish', authMiddleware, async (req, res) => {
    const userId = req.user.id;
    const { repoName, tempPath, readme, gitignore, isPrivate } = req.body;

    db.get('SELECT accessToken FROM github_integrations WHERE userId = ?', [userId], async (err, integration) => {
        if (err || !integration) return res.status(401).json({ message: 'GitHub not connected' });

        const octokit = new Octokit({ auth: integration.accessToken });

        try {
            // 1. Create Repo on GitHub
            const { data: repo } = await octokit.repos.createForAuthenticatedUser({
                name: repoName,
                private: isPrivate === 'true',
                auto_init: false
            });

            // 2. Prepare local files
            fs.writeFileSync(path.join(tempPath, 'README.md'), readme);
            fs.writeFileSync(path.join(tempPath, '.gitignore'), gitignore);

            // 3. Git operations
            const git = simpleGit(tempPath);
            await git.init();
            await git.add('.');
            
            // AI Commit message
            const commitPrompt = `Generate a concise git commit message for the initial commit of a project with these files: ${repoName}`;
            const model = genAI.getGenerativeModel({ model: "gemini-flash-latest" });
            const commitResult = await model.generateContent(commitPrompt);
            const commitMsg = commitResult.response.text().trim();

            await git.commit(commitMsg || 'Initial commit from CampusForge AI');
            await git.branch(['-M', 'main']);
            
            // Add remote with token for auth
            const remoteUrl = `https://x-access-token:${integration.accessToken}@github.com/${repo.full_name}.git`;
            await git.addRemote('origin', remoteUrl);
            await git.push('origin', 'main');

            // 4. Cleanup
            // fs.rmSync(tempPath, { recursive: true, force: true }); // Keep for now or delete later

            db.run(
                'INSERT INTO github_projects (userId, repoName, repoUrl) VALUES (?, ?, ?)',
                [userId, repoName, repo.html_url]
            );

            res.json({ message: 'Published successfully!', url: repo.html_url });
        } catch (err) {
            console.error(err);
            res.status(500).json({ message: 'Publishing failed', error: err.message });
        }
    });
});

module.exports = router;
