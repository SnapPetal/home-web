export default function Projects() {
    const githubOrganization = "SnapPetal";

    const projects = [
        {
            name: "Project 1",
            description: "This is an awesome project about web development.",
            link: `https://github.com/${githubOrganization}/project-1`,
        },
        {
            name: "Project 2",
            description: "This project demonstrates amazing solutions for AI.",
            link: `https://github.com/${githubOrganization}/project-2`,
        },
        {
            name: "Project 3",
            description: "Another great project to enhance user experience.",
            link: `https://github.com/${githubOrganization}/project-3`,
        },
    ];

    return (
        <div className="min-h-screen px-8 py-12 bg-gray-50 dark:bg-gray-800">
            <h1 className="text-center text-3xl font-bold text-gray-800 dark:text-gray-100 mb-8">
                My Projects
            </h1>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
                {projects.map((project, index) => (
                    <div
                        key={index}
                        className="rounded-lg shadow-lg bg-white dark:bg-gray-700 p-6 hover:scale-105 transform transition"
                    >
                        <h2 className="text-xl font-semibold text-gray-800 dark:text-gray-100">
                            {project.name}
                        </h2>
                        <p className="text-gray-600 dark:text-gray-300 mt-3">{project.description}</p>
                        <a
                            href={project.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block mt-4 text-blue-600 dark:text-blue-400 hover:underline"
                        >
                            View Project
                        </a>
                    </div>
                ))}
            </div>
            <footer className="mt-12 text-center">
                <a
                    href={`https://github.com/${githubOrganization}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 dark:text-blue-400 hover:underline"
                >
                    View More on SnapPetal GitHub
                </a>
            </footer>
        </div>
    );
}