export default function Index() {
  const githubOrganization = "SnapPetal";

  return (
      <div className="h-screen flex items-center justify-center bg-gray-100 dark:bg-gray-900">
        <div className="max-w-4xl text-center">
          <h1 className="text-4xl font-extrabold text-gray-800 dark:text-gray-100">
            Hi, I&apos;m Thon Becker 👋
          </h1>
          <p className="mt-4 text-lg text-gray-600 dark:text-gray-300">
            Welcome to my personal website! I&apos;m a developer passionate about creating amazing
            projects and working with modern technologies.
          </p>
          <div className="mt-6 space-x-4">
            <a
                href="/my-personal-app/app/routes/projects"
                className="px-4 py-2 rounded-md bg-blue-600 text-white hover:bg-blue-500"
            >
              View My Projects
            </a>
            <a
                href={`https://github.com/${githubOrganization}`}
                target="_blank"
                rel="noopener noreferrer"
                className="px-4 py-2 rounded-md border border-blue-600 text-blue-600 hover:bg-blue-600 hover:text-white"
            >
              SnapPetal on GitHub
            </a>
          </div>
        </div>
      </div>
  );
}